/**
 * Dynamic YouTube InnerTube config — memory → Redis → Mongo → .env fallback.
 * Used by youtubeInnertubeConfig.js on the hot extraction path.
 */

import mongoose from 'mongoose';
import SystemConfig from '../models/SystemConfig.js';
import { getRedisClient, REDIS_CONFIG } from '../config/redis.js';
import { resolveRuntimeEnvironment } from './systemTutorConfig.js';

const MEMORY_TTL_MS = 10_000;
const REDIS_TTL_SEC = REDIS_CONFIG.TTL.LONG;
const MONGO_LOOKUP_MS = 2_500;

/** env → { data, ts } */
const memoryByEnv = new Map();
/** env → Promise */
const inflightMongo = new Map();

function youtubeConfigRedisKey(env) {
  return `${REDIS_CONFIG.KEY_PREFIX}cache:system:youtube-extraction:v1:${env}`;
}

function envTrim(key) {
  const v = process.env[key];
  if (v == null || typeof v !== 'string') return '';
  return v.trim();
}

/**
 * @param {{ poToken?: string, visitorData?: string, proxyUrl?: string } | null | undefined} docYoutube
 * @param {string} env
 */
export function normalizeYoutubeExtractionPayload(docYoutube, env) {
  const e = env || resolveRuntimeEnvironment();
  const poFromDb = String(docYoutube?.poToken || '').trim();
  const vdFromDb = String(docYoutube?.visitorData || '').trim();
  const proxyFromDb = String(docYoutube?.proxyUrl || '').trim();

  const poFromEnv = envTrim('YOUTUBE_PO_TOKEN');
  const vdFromEnv = envTrim('YOUTUBE_VISITOR_DATA');
  const proxyFromEnv = envTrim('YOUTUBE_PROXY_URL');

  const poToken = poFromDb || poFromEnv;
  const visitorData = vdFromDb || vdFromEnv;
  const proxyUrl = proxyFromDb || proxyFromEnv;

  return {
    environment: e,
    poToken,
    visitorData,
    proxyUrl,
    sources: {
      poToken: poFromDb ? 'database' : poFromEnv ? 'env' : 'none',
      visitorData: vdFromDb ? 'database' : vdFromEnv ? 'env' : 'none',
      proxyUrl: proxyFromDb ? 'database' : proxyFromEnv ? 'env' : 'none',
    },
  };
}

/**
 * Admin-facing payload (includes DB-stored values even when empty).
 * @param {{ youtubeExtraction?: object, updatedAt?: Date } | null} doc
 * @param {string} env
 */
export function adminYoutubeExtractionView(doc, env) {
  const e = env || resolveRuntimeEnvironment();
  const yt = doc?.youtubeExtraction || {};
  const stored = {
    youtubePoToken: String(yt.poToken || '').trim(),
    youtubeVisitorData: String(yt.visitorData || '').trim(),
    youtubeProxyUrl: String(yt.proxyUrl || '').trim(),
  };
  const effective = normalizeYoutubeExtractionPayload(yt, e);
  return {
    environment: e,
    stored,
    effective: {
      youtubePoToken: effective.poToken,
      youtubeVisitorData: effective.visitorData,
      youtubeProxyUrl: effective.proxyUrl,
    },
    sources: effective.sources,
    mongoConfigured: Boolean(doc),
    updatedAt: doc?.updatedAt ?? null,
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

export function bustYoutubeExtractionMemory(env = null) {
  if (env) memoryByEnv.delete(env);
  else memoryByEnv.clear();
}

async function redisGetParsed(env) {
  try {
    const redis = getRedisClient('high_frequency');
    if (!redis || redis.status !== 'ready') return null;
    const raw = await redis.get(youtubeConfigRedisKey(env));
    if (!raw) return null;
    const o = JSON.parse(raw);
    return normalizeYoutubeExtractionPayload(o, env);
  } catch {
    return null;
  }
}

async function redisSetPayload(env, youtubeExtraction) {
  try {
    const redis = getRedisClient('high_frequency');
    if (!redis || redis.status !== 'ready') return;
    await redis.setex(
      youtubeConfigRedisKey(env),
      REDIS_TTL_SEC,
      JSON.stringify({
        poToken: youtubeExtraction.poToken || '',
        visitorData: youtubeExtraction.visitorData || '',
        proxyUrl: youtubeExtraction.proxyUrl || '',
      }),
    );
  } catch (e) {
    console.warn('[systemYoutubeConfig] Redis SET skipped:', e?.message || e);
  }
}

function isMongoReady() {
  return mongoose.connection?.readyState === 1;
}

async function loadFromMongoAndWarmRedis(env) {
  if (!isMongoReady()) {
    const payload = normalizeYoutubeExtractionPayload(null, env);
    memorySet(env, payload);
    return payload;
  }

  try {
    const doc = await SystemConfig.findOne({ environment: env })
      .select('youtubeExtraction')
      .lean()
      .maxTimeMS(MONGO_LOOKUP_MS);
    const payload = normalizeYoutubeExtractionPayload(doc?.youtubeExtraction, env);
    if (doc) {
      await redisSetPayload(env, doc.youtubeExtraction || {});
    }
    memorySet(env, payload);
    return payload;
  } catch (err) {
    console.warn('[systemYoutubeConfig] Mongo load failed — env fallback:', err?.message || err);
    const payload = normalizeYoutubeExtractionPayload(null, env);
    memorySet(env, payload);
    return payload;
  }
}

/**
 * Refresh Redis + memory from Mongo (after admin PUT).
 * @param {string} env
 */
export async function refreshYoutubeExtractionCacheForEnvironment(env) {
  const target = env || resolveRuntimeEnvironment();
  bustYoutubeExtractionMemory(target);
  return loadFromMongoAndWarmRedis(target);
}

/**
 * Effective YouTube extraction config for Innertube (hot path).
 * @returns {Promise<{ environment: string, poToken: string, visitorData: string, proxyUrl: string, sources: object }>}
 */
export async function getYoutubeExtractionConfig() {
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

/**
 * @param {string} env
 * @param {{ poToken?: string, visitorData?: string, proxyUrl?: string }} patch
 * @param {{ updatedBy?: import('mongoose').Types.ObjectId, lastUpdatedIP?: string }} [audit]
 */
export async function writeYoutubeExtractionToMongo(env, patch, audit = {}) {
  const $set = {};
  if (patch.poToken !== undefined) {
    $set['youtubeExtraction.poToken'] = String(patch.poToken || '').trim();
  }
  if (patch.visitorData !== undefined) {
    $set['youtubeExtraction.visitorData'] = String(patch.visitorData || '').trim();
  }
  if (patch.proxyUrl !== undefined) {
    $set['youtubeExtraction.proxyUrl'] = String(patch.proxyUrl || '').trim();
  }
  if (audit.updatedBy) $set.updatedBy = audit.updatedBy;
  if (audit.lastUpdatedIP) $set.lastUpdatedIP = audit.lastUpdatedIP;
  return SystemConfig.findOneAndUpdate(
    { environment: env },
    { $set },
    { new: true, runValidators: true },
  ).select('environment youtubeExtraction updatedAt');
}
