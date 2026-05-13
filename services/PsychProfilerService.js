/**
 * ======================================================================================
 * 🧠 PSYCH PROFILER SERVICE
 * ======================================================================================
 * Tracks user behavioral events, builds psychology profiles, and serves them
 * to the feed algorithm for personalized content delivery.
 *
 * Architecture:
 * - Events stored in Redis as a list (fast writes, max 200 events/user, TTL 7 days)
 * - Profile computed from Redis events and persisted to MongoDB (compressed gzip)
 * - Profile recomputed every 15 minutes for active users (batch job)
 * - getFeedProfile() reads from MongoDB cache (fast), falls back to real-time compute
 *
 * Event Weights:
 *   PURCHASE_BANK  → +20 per tag/category
 *   STUDY_BANK     → +10 per tag/category
 *   IMPORT_BANK    → +8  per tag/category
 *   COMMENT        → +5  per tag/category
 *   LIKE_POST      → +3  per tag/category
 *   VIEW_BANK      → +1  per tag/category
 * ======================================================================================
 */

import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import mongoose from "mongoose";
import redis from "../config/redis.js";
import UserPsychProfile from "../models/UserPsychProfile.js";

const gzipAsync   = promisify(gzip);
const gunzipAsync = promisify(gunzip);

// ── Constants ─────────────────────────────────────────────────────────────────────────

const MAX_EVENTS_PER_USER  = 200;  // Redis list cap
const EVENT_TTL_SECONDS    = 7 * 24 * 3600; // 7 days
const PROFILE_TTL_SECONDS  = 15 * 60;       // 15 min Redis cache for profile
const BATCH_JOB_INTERVAL   = 15 * 60 * 1000; // 15 min

const EVENT_WEIGHTS = {
    PURCHASE_BANK: 20,
    STUDY_BANK:    10,
    IMPORT_BANK:   8,
    COMMENT:       5,
    LIKE_POST:     3,
    VIEW_BANK:     1,
    REPOST:        4
};

const REDIS_EVENTS_KEY  = (uid) => `aipc:psych:events:${uid}`;
const REDIS_PROFILE_KEY = (uid) => `aipc:psych:profile:${uid}`;

// ── Helpers ───────────────────────────────────────────────────────────────────────────

const compress = async (obj) => {
    const buf = await gzipAsync(Buffer.from(JSON.stringify(obj), 'utf-8'));
    return buf;
};

const decompress = async (buf) => {
    if (!buf) return null;
    try {
        const decompressed = await gunzipAsync(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
        return JSON.parse(decompressed.toString('utf-8'));
    } catch {
        return null;
    }
};

const isRedisReady = () => redis && redis.status === 'ready';

// ── Core: Compute profile from event list ────────────────────────────────────────────

/**
 * Compute a psychology profile from a list of raw events.
 * Returns a profile object ready to save to UserPsychProfile.
 */
const computeProfile = (events) => {
    const categoryScores  = {};
    const keywordScores   = {};
    const hourlyActivity  = new Array(24).fill(0);
    const eventCount      = { like: 0, import: 0, study: 0, purchase: 0, comment: 0, view: 0 };
    let bankInteractions  = 0;
    let postInteractions  = 0;
    let paidInterest      = false;

    for (const ev of events) {
        const weight = EVENT_WEIGHTS[ev.type] || 1;
        const hour   = ev.hour ?? new Date(ev.ts || Date.now()).getHours();

        hourlyActivity[hour] = (hourlyActivity[hour] || 0) + 1;

        // Count event types
        if (ev.type === 'LIKE_POST')     postInteractions += weight;
        if (ev.type === 'IMPORT_BANK')   bankInteractions += weight;
        if (ev.type === 'STUDY_BANK')    bankInteractions += weight;
        if (ev.type === 'VIEW_BANK')     bankInteractions += weight;
        if (ev.type === 'PURCHASE_BANK') { bankInteractions += weight; paidInterest = true; }
        if (ev.type === 'COMMENT')       (ev.contentType === 'bank' ? bankInteractions : postInteractions) + weight;

        // Map event to event count buckets
        const countKey = {
            LIKE_POST: 'like', IMPORT_BANK: 'import', STUDY_BANK: 'study',
            PURCHASE_BANK: 'purchase', COMMENT: 'comment', VIEW_BANK: 'view'
        }[ev.type];
        if (countKey) eventCount[countKey] = (eventCount[countKey] || 0) + 1;

        // Accumulate category scores
        for (const cat of (ev.categories || ev.tags || [])) {
            const key = cat.trim().toLowerCase();
            if (key) categoryScores[key] = (categoryScores[key] || 0) + weight;
        }

        // Accumulate keyword scores
        for (const kw of (ev.keywords || [])) {
            const key = kw.trim().toLowerCase();
            if (key && key.length > 2) keywordScores[key] = (keywordScores[key] || 0) + weight;
        }
    }

    // Sort categories by score, take top 10
    const sortedCategories = Object.entries(categoryScores)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([category, score]) => ({ category, score }));

    // Sort keywords by score, take top 20
    const sortedKeywords = Object.entries(keywordScores)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .map(([kw]) => kw);

    // Peak active hours (top 4)
    const peakHours = hourlyActivity
        .map((count, hour) => ({ hour, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 4)
        .filter(h => h.count > 0)
        .map(h => h.hour);

    // Engagement level
    const totalEvents = events.length;
    const engagementLevel = totalEvents >= 50 ? 'high' :
                            totalEvents >= 20 ? 'medium' :
                            totalEvents >= 5  ? 'low' : 'new';

    // Content preference
    const totalInteractions = bankInteractions + postInteractions || 1;
    const banksRatio = bankInteractions / totalInteractions;

    return {
        topCategories:      sortedCategories,
        topKeywords:        sortedKeywords,
        contentPreference:  { banksRatio, paidInterest },
        engagementLevel,
        peakHours,
        _raw: { categoryScores, keywordScores, hourlyActivity, eventCount }
    };
};

// ── Public API ────────────────────────────────────────────────────────────────────────

/**
 * Track a user behavior event.
 * Called from controllers after significant actions.
 * Non-blocking — never delays the main request.
 *
 * @param {string} userId
 * @param {string} type   - EVENT_WEIGHTS key
 * @param {object} meta   - { tags, categories, keywords, contentType }
 */
export const trackEvent = (userId, type, meta = {}) => {
    if (!userId || !type) return;

    setImmediate(async () => {
        try {
            if (!isRedisReady()) return;

            const event = {
                type,
                ts:          Date.now(),
                hour:        new Date().getHours(),
                categories:  (meta.tags || meta.categories || []).slice(0, 10),
                keywords:    (meta.keywords || []).slice(0, 10),
                contentType: meta.contentType || 'unknown'
            };

            const key = REDIS_EVENTS_KEY(userId.toString());
            // LPUSH → keep latest first. LTRIM → cap at MAX_EVENTS
            await redis.lpush(key, JSON.stringify(event));
            await redis.ltrim(key, 0, MAX_EVENTS_PER_USER - 1);
            await redis.expire(key, EVENT_TTL_SECONDS);

            // Invalidate cached profile so next feed request recomputes
            await redis.del(REDIS_PROFILE_KEY(userId.toString()));
        } catch { /* non-fatal */ }
    });
};

/**
 * Get (or compute) a user's psychology profile.
 * Used by feed algorithm. Returns null for new users (use default feed).
 *
 * Reads from:
 *   1. Redis cache (15 min TTL) → fastest
 *   2. MongoDB (compressed) → medium
 *   3. Real-time compute from Redis events → slowest, saves to MongoDB
 */
export const getFeedProfile = async (userId) => {
    const uid = userId.toString();

    // 1. Redis cache
    if (isRedisReady()) {
        try {
            const cached = await redis.get(REDIS_PROFILE_KEY(uid));
            if (cached) return JSON.parse(cached);
        } catch { /* non-fatal */ }
    }

    // 2. MongoDB cache
    const dbProfile = await UserPsychProfile.findOne({ userId }).lean();
    if (dbProfile) {
        const profile = {
            topCategories:     dbProfile.topCategories || [],
            topKeywords:       dbProfile.topKeywords || [],
            contentPreference: dbProfile.contentPreference || {},
            engagementLevel:   dbProfile.engagementLevel || 'new',
            peakHours:         dbProfile.peakHours || []
        };
        // Cache in Redis
        if (isRedisReady()) {
            redis.set(REDIS_PROFILE_KEY(uid), JSON.stringify(profile), 'EX', PROFILE_TTL_SECONDS).catch(() => {});
        }
        return profile;
    }

    // 3. Real-time compute from Redis events
    if (isRedisReady()) {
        try {
            const rawEvents = await redis.lrange(REDIS_EVENTS_KEY(uid), 0, -1);
            if (rawEvents.length === 0) return null;

            const events = rawEvents.map(e => { try { return JSON.parse(e); } catch { return null; } }).filter(Boolean);
            const computed = computeProfile(events);

            // Save to MongoDB (async, non-blocking)
            saveProfileToMongo(userId, computed, events).catch(() => {});

            // Cache in Redis
            if (isRedisReady()) {
                redis.set(REDIS_PROFILE_KEY(uid), JSON.stringify(computed), 'EX', PROFILE_TTL_SECONDS).catch(() => {});
            }
            return computed;
        } catch { return null; }
    }

    return null;
};

/**
 * Save computed profile to MongoDB with gzip-compressed detail data.
 */
const saveProfileToMongo = async (userId, computed, rawEvents) => {
    try {
        const compressedData = await compress({
            categoryScores:  computed._raw?.categoryScores || {},
            keywordScores:   computed._raw?.keywordScores  || {},
            hourlyActivity:  computed._raw?.hourlyActivity || [],
            eventCount:      computed._raw?.eventCount     || {},
            recentTags:      rawEvents.flatMap(e => e.categories || []).slice(0, 50)
        });

        await UserPsychProfile.findOneAndUpdate(
            { userId },
            {
                $set: {
                    topCategories:     computed.topCategories,
                    topKeywords:       computed.topKeywords,
                    contentPreference: computed.contentPreference,
                    engagementLevel:   computed.engagementLevel,
                    peakHours:         computed.peakHours,
                    compressedData,
                    lastUpdated:       new Date()
                },
                $inc: { version: 1 }
            },
            { upsert: true, new: true }
        );
    } catch { /* non-fatal */ }
};

// ── Batch Profile Updater (runs every 15 min) ─────────────────────────────────────────

/**
 * Batch job: recomputes profiles for users who have recent events but stale profiles.
 * Runs every BATCH_JOB_INTERVAL ms.
 */
const runBatchProfileUpdate = async () => {
    if (!isRedisReady()) return;
    try {
        // Find MongoDB profiles not updated in last 15 minutes
        const staleProfiles = await UserPsychProfile.find({
            lastUpdated: { $lt: new Date(Date.now() - BATCH_JOB_INTERVAL) }
        }).select('userId').limit(50).lean();

        for (const p of staleProfiles) {
            const uid = p.userId.toString();
            const rawEvents = await redis.lrange(REDIS_EVENTS_KEY(uid), 0, -1);
            if (rawEvents.length === 0) continue;

            const events  = rawEvents.map(e => { try { return JSON.parse(e); } catch { return null; } }).filter(Boolean);
            const computed = computeProfile(events);
            await saveProfileToMongo(p.userId, computed, events);
            await redis.del(REDIS_PROFILE_KEY(uid));
        }
    } catch { /* non-fatal, batch job */ }
};

// Start batch updater
setInterval(runBatchProfileUpdate, BATCH_JOB_INTERVAL);

/**
 * Admin panel: full psychology document + decompressed behavioral detail (categoryScores, hourlyActivity, …).
 */
export async function getAdminPsychProfile(userId) {
    const uid = String(userId || "");
    if (!mongoose.Types.ObjectId.isValid(uid)) {
        return { found: false, profile: null };
    }

    const doc = await UserPsychProfile.findOne({ userId: uid }).lean();
    if (!doc) {
        return { found: false, profile: null };
    }

    let detail = null;
    try {
        if (doc.compressedData) {
            detail = await decompress(doc.compressedData);
        }
    } catch {
        detail = null;
    }

    return {
        found: true,
        profile: {
            topCategories: doc.topCategories || [],
            topKeywords: doc.topKeywords || [],
            contentPreference: doc.contentPreference || {},
            engagementLevel: doc.engagementLevel || "new",
            peakHours: doc.peakHours || [],
            version: doc.version,
            lastUpdated: doc.lastUpdated,
            createdAt: doc.createdAt,
            detail,
        },
    };
}

export default { trackEvent, getFeedProfile };
