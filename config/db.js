/**
 * Dual-database wiring for the main app cluster vs. dedicated feed / social cluster.
 *
 * - `mainDB`: default mongoose connection (`MONGO_URI`) — users, exams, banks, hybrid outbox (TitanDB).
 * - `feedDB`: `mongoose.createConnection(FEED_DB_URI)` — Post, Story, FeedPost, UserBehavior, UserProfileMatrix.
 *
 * `analyticsDB` is an alias for `feedDB` (backward compatibility).
 *
 * Fallback: if FEED_DB_URI is unreachable, the feed connection transparently
 * retries and then falls back to MONGO_URI so feed writes still land in the
 * main cluster rather than silently failing.
 */
import mongoose from "mongoose";

/** Parse positive int from env; keeps defaults stable for 1GB VPS + Atlas/Upstash free tiers. */
function envInt(key, fallback) {
    const n = parseInt(String(process.env[key] ?? ""), 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Shared driver knobs: slower heartbeats + zlib on the wire save Atlas ops/socket chatter
 * and egress toward free-tier quotas — no behavioral change to app queries.
 *
 * Production: autoIndex=false skips per-model index builds at boot (major CPU + tail latency
 * savings). Run `npm run db:index` after schema changes / new deploys.
 */
const SHARED_MONGO_OPTS = {
    serverSelectionTimeoutMS: 15000,
    socketTimeoutMS: 45000,
    connectTimeoutMS: 15000,
    heartbeatFrequencyMS: 30000,
    maxIdleTimeMS: 30000,
    compressors: ["zlib"],
    zlibCompressionLevel: 3,
    ...(process.env.NODE_ENV === "production" ? { autoIndex: false } : {}),
};

const mainMax = envInt("MONGO_MAX_POOL_SIZE", 15);
const mainMin = Math.min(envInt("MONGO_MIN_POOL_SIZE", 2), mainMax);

/** Main cluster (`mongoose` default) — exams, users, Titan outbox. See .env.example for tuning. */
export const MAIN_POOL_OPTIONS = {
    ...SHARED_MONGO_OPTS,
    maxPoolSize: mainMax,
    minPoolSize: mainMin,
};

const feedMax = envInt("FEED_MAX_POOL_SIZE", 8);
const feedMin = Math.min(envInt("FEED_MIN_POOL_SIZE", 1), feedMax);

/** Feed / social cluster — lean second pool when FEED_DB_URI is separate; same URI = two pools by design. */
const FEED_POOL_OPTIONS = {
    ...SHARED_MONGO_OPTS,
    maxPoolSize: feedMax,
    minPoolSize: feedMin,
};

const feedUri =
    typeof process.env.FEED_DB_URI === "string" ? process.env.FEED_DB_URI.trim() : "";
const mainUri =
    typeof process.env.MONGO_URI === "string" ? process.env.MONGO_URI.trim() : "";

/** Active default connection after TitanDB.init — exam/profile data only (not feed collections). */
export const mainDB = mongoose.connection;

/**
 * Dedicated feed/social cluster.
 * Created **unconnected** — models register immediately and buffer ops.
 * Actual TCP handshake happens inside `connectAnalyticsDatabase()`.
 */
export const feedDB = mongoose.createConnection();
feedDB.on("error", (err) =>
    console.error("❌ [db] Feed MongoDB error:", err.message),
);

/** @deprecated Use `feedDB` — same connection instance. */
export const analyticsDB = feedDB;

const MAX_RETRIES = 2;
const RETRY_BASE_MS = 2000;

/**
 * Connect the feed DB with automatic fallback: FEED_DB_URI → MONGO_URI.
 * Retries each URI up to MAX_RETRIES times with linear back-off before
 * moving to the next candidate.
 * @returns {Promise<boolean>} true when connected
 */
export async function connectAnalyticsDatabase() {
    if (feedDB.readyState === 1) return true;

    const candidates = [];
    if (feedUri) candidates.push({ uri: feedUri, label: "FEED_DB_URI" });
    if (mainUri && mainUri !== feedUri)
        candidates.push({ uri: mainUri, label: "MONGO_URI (fallback)" });

    if (candidates.length === 0) {
        console.warn(
            "⚠️ [db] Neither FEED_DB_URI nor MONGO_URI set — feed writes disabled.",
        );
        return false;
    }

    for (const { uri, label } of candidates) {
        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                console.log(
                    `🔄 [db] Feed MongoDB → ${label} (attempt ${attempt}/${MAX_RETRIES})…`,
                );
                await feedDB.openUri(uri, FEED_POOL_OPTIONS);
                console.log(`✅ [db] Feed MongoDB connected (${label})`);
                return true;
            } catch (e) {
                console.warn(
                    `⚠️ [db] Feed MongoDB attempt ${attempt}/${MAX_RETRIES} via ${label} failed:`,
                    e?.message || e,
                );
                if (attempt < MAX_RETRIES) {
                    await new Promise((r) => setTimeout(r, RETRY_BASE_MS * attempt));
                }
            }
        }
    }

    console.error(
        "❌ [db] Feed MongoDB could not connect via any URI. Feed writes are offline.",
    );
    return false;
}

/** @deprecated Renamed internally to FEED_POOL_OPTIONS; kept for any external imports. */
export const POOL_OPTIONS = FEED_POOL_OPTIONS;
