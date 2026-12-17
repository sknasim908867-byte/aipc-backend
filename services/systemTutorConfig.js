/**
 * Dynamic AI Tutor economy — Redis cache → Mongo SystemConfig fallback.
 * Hot-path friendly: short in-memory TTL + Redis + single-flight Mongo loads per env.
 */

import SystemConfig from "../models/SystemConfig.js";
import { getRedisClient, REDIS_CONFIG } from "../config/redis.js";

export const DEFAULT_FREE_TUTOR_DAILY_LIMIT = 10;
export const DEFAULT_TUTOR_SILVER_COST_PER_QUESTION = 2;

const MEMORY_TTL_MS = 10_000;
const REDIS_TTL_SEC = REDIS_CONFIG.TTL.LONG;

/** env → { data, ts } */
const memoryByEnv = new Map();
/** env → Promise (single-flight to Mongo) */
const inflightMongo = new Map();

export function resolveRuntimeEnvironment() {
    const n = String(process.env.NODE_ENV || "development").toLowerCase();
    if (n === "production") return "production";
    if (n === "staging") return "staging";
    return "development";
}

function tutorEconomyRedisKey(env) {
    return `${REDIS_CONFIG.KEY_PREFIX}cache:system:tutor-economy:v1:${env}`;
}

function clampInt(n, min, max, fallback) {
    if (n === undefined || n === null) return fallback;
    const x = Number(n);
    if (!Number.isFinite(x)) return fallback;
    return Math.min(max, Math.max(min, Math.round(x)));
}

/**
 * Normalize tutor limits from a Mongo lean doc (missing fields → sensible defaults).
 * @param {{ freeTutorDailyLimit?: number, tutorSilverCostPerQuestion?: number } | null} doc
 * @param {string} env
 */
export function normalizeTutorEconomyPayload(doc, env) {
    const e = env || resolveRuntimeEnvironment();
    const free = clampInt(
        doc?.freeTutorDailyLimit,
        0,
        500,
        DEFAULT_FREE_TUTOR_DAILY_LIMIT
    );
    const silver = clampInt(
        doc?.tutorSilverCostPerQuestion,
        0,
        100_000,
        DEFAULT_TUTOR_SILVER_COST_PER_QUESTION
    );
    return {
        environment: e,
        freeTutorDailyLimit: free,
        tutorSilverCostPerQuestion: silver,
    };
}

function memoryGet(env) {
    const row = memoryByEnv.get(env);
    if (!row) return null;
    if (Date.now() - row.ts > MEMORY_TTL_MS) {
        memoryByEnv.delete(env);
        return null;
    }
    return row.data;
}

function memorySet(env, data) {
    memoryByEnv.set(env, { data, ts: Date.now() });
}

export function bustTutorEconomyMemory(env = null) {
    if (env) memoryByEnv.delete(env);
    else memoryByEnv.clear();
}

async function redisGetParsed(env) {
    try {
        const redis = getRedisClient("high_frequency");
        if (!redis || redis.status !== "ready") return null;
        const raw = await redis.get(tutorEconomyRedisKey(env));
        if (!raw) return null;
        const o = JSON.parse(raw);
        return normalizeTutorEconomyPayload(o, env);
    } catch {
        return null;
    }
}

async function redisSetPayload(env, payload) {
    try {
        const redis = getRedisClient("high_frequency");
        if (!redis || redis.status !== "ready") return;
        await redis.setex(
            tutorEconomyRedisKey(env),
            REDIS_TTL_SEC,
            JSON.stringify(payload)
        );
    } catch (e) {
        console.warn("[systemTutorConfig] Redis SET tutor economy skipped:", e?.message || e);
    }
}

async function loadFromMongoAndWarmRedis(env) {
    const doc = await SystemConfig.findOne({ environment: env })
        .select("freeTutorDailyLimit tutorSilverCostPerQuestion")
        .lean();
    let payload = normalizeTutorEconomyPayload(doc, env);
    // One-time product bump: legacy deployments stored 1 silver per explanation
    if (doc && payload.tutorSilverCostPerQuestion === 1) {
        payload = { ...payload, tutorSilverCostPerQuestion: 2 };
        await SystemConfig.updateOne(
            { environment: env },
            { $set: { tutorSilverCostPerQuestion: 2 } }
        ).catch(() => {});
    }
    if (doc) {
        await redisSetPayload(env, payload);
    }
    memorySet(env, payload);
    return payload;
}

/**
 * Refresh Redis + memory from Mongo (after admin PUT or full config update).
 * @param {string} env
 */
export async function refreshTutorEconomyCacheForEnvironment(env) {
    const target = env || resolveRuntimeEnvironment();
    bustTutorEconomyMemory(target);
    return loadFromMongoAndWarmRedis(target);
}

/**
 * Effective tutor economy for this runtime environment.
 * @returns {Promise<{ environment: string, freeTutorDailyLimit: number, tutorSilverCostPerQuestion: number }>}
 */
export async function getTutorEconomyConfig() {
    const env = resolveRuntimeEnvironment();

    const m = memoryGet(env);
    if (m) return m;

    const fromRedis = await redisGetParsed(env);
    if (fromRedis) {
        memorySet(env, fromRedis);
        return fromRedis;
    }

    if (inflightMongo.has(env)) {
        return inflightMongo.get(env);
    }

    const p = loadFromMongoAndWarmRedis(env).finally(() => {
        inflightMongo.delete(env);
    });
    inflightMongo.set(env, p);
    return p;
}

export async function getTutorSilverCostPerQuestion() {
    const cfg = await getTutorEconomyConfig();
    return cfg.tutorSilverCostPerQuestion;
}
