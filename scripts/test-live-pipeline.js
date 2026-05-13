/**
 * E2E smoke test: publish a YOLO_LIVE-shaped message to Redis `aipc:fcm:push`
 * so the running backend subscriber can fan out FCM to YOLO followers.
 *
 * Channel ownership:
 *   aipc:fcm:push      — Live Server → Backend  (FCM push triggers; subscribed by liveBridgeSubscriber.js)
 *   aipc:backend:push  — Backend     → Live Server  (Socket.io room events; DO NOT use here)
 *
 * Run from the backend root:
 *   node scripts/test-live-pipeline.js
 *
 * Optional: set LIVE_PIPELINE_USER_ID in .env to force a specific host user id.
 * Otherwise the script picks a `following` value from yolo_follows with ≥1 follower.
 */

import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import Redis from "ioredis";
import mongoose from "mongoose";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const BACKEND_PUSH_CH = "aipc:fcm:push";   // Live Server → Backend FCM triggers (subscribed by liveBridgeSubscriber.js)

function getPublisherRedisUrl() {
    const local =
        process.env.REDIS_LOCAL_URL ||
        (process.env.LIVE_SERVER_REDIS_HOST
            ? `redis://:${process.env.REDIS_PASSWORD || "aipc_mega_redis_2026"}@${process.env.LIVE_SERVER_REDIS_HOST}:${process.env.REDIS_PORT || 6379}`
            : null);
    const cloud = process.env.REDIS_UPSTASH_URL || process.env.REDIS_URL;
    return local || cloud;
}

function redisClientOptions(url) {
    const isTls = url.startsWith("rediss://");
    return {
        maxRetriesPerRequest: 1,
        connectTimeout: 10000,
        tls: isTls ? { rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== "false" } : undefined,
    };
}

async function resolveHostUserIdWithFollowers() {
    const explicit = process.env.LIVE_PIPELINE_USER_ID?.trim();
    if (explicit) {
        console.log(`[test-live-pipeline] Using LIVE_PIPELINE_USER_ID from env: ${explicit}`);
        return explicit;
    }

    const uri = process.env.MONGO_URI;
    if (!uri) {
        console.error("[test-live-pipeline] MONGO_URI is not set; cannot look up a host with followers.");
        process.exit(1);
    }

    await mongoose.connect(uri);
    const col = mongoose.connection.db.collection("yolo_follows");

    const rows = await col
        .aggregate([
            { $group: { _id: "$following", n: { $sum: 1 } } },
            { $match: { _id: { $exists: true, $ne: null, $ne: "" }, n: { $gte: 1 } } },
            { $sort: { n: -1 } },
            { $limit: 1 },
        ])
        .toArray();

    await mongoose.disconnect();

    const id = rows[0]?._id != null ? String(rows[0]._id) : null;
    if (!id) {
        console.error(
            "[test-live-pipeline] No YOLO host with followers found in yolo_follows. " +
                "Follow someone from the app, or set LIVE_PIPELINE_USER_ID in .env to a real user id.",
        );
        process.exit(1);
    }

    console.log(`[test-live-pipeline] Resolved host userId from DB (has followers): ${id}`);
    return id;
}

async function main() {
    const redisUrl = getPublisherRedisUrl();
    if (!redisUrl) {
        console.error(
            "[test-live-pipeline] No Redis URL. Set REDIS_LOCAL_URL or LIVE_SERVER_REDIS_HOST, or REDIS_UPSTASH_URL / REDIS_URL.",
        );
        process.exit(1);
    }

    const userId = await resolveHostUserIdWithFollowers();

    const payload = {
        type: "YOLO_LIVE",
        roomId: "test_room_123",
        userId,
        userName: "TestHost",
    };

    const client = new Redis(redisUrl, redisClientOptions(redisUrl));

    try {
        await client.publish(BACKEND_PUSH_CH, JSON.stringify(payload));
        console.log(
            "🟢 Test event published to Redis. Please check your Backend terminal to see if the Subscriber received it, and check your App/Device to see if a push notification arrived.",
        );
    } finally {
        await client.quit();
    }
}

main().catch((err) => {
    console.error("[test-live-pipeline]", err);
    process.exit(1);
});
