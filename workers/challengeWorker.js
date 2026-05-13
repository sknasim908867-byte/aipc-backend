/**
 * ======================================================================================
 * ⚔️ CHALLENGE EXPIRY WORKER (BullMQ)
 * ======================================================================================
 * Processes "expire" jobs from the "challenge-expiry" queue.
 * Start alongside the main server: node workers/challengeWorker.js
 * Or import and register in server.js for single-process deployments.
 * ======================================================================================
 */

import 'dotenv/config';
import { Worker } from "bullmq";
// Use the dedicated BullMQ connection factory (enableOfflineQueue:true, maxRetriesPerRequest:null)
import { createBullMQConnection } from "../config/redis.js";
import { expireChallengeJob } from "../controllers/challengeController.js";
import TitanDB from "../services/hybridDb.js";

// Connect DB before processing jobs
await TitanDB.connect();

const bullConn = createBullMQConnection();
if (!bullConn) {
    console.warn("⚠️ [CHALLENGE WORKER] No Redis configured — exiting (start Redis and re-run).");
    process.exit(0);
}
bullConn.on("error", (err) => {
    console.warn("⚠️ [CHALLENGE WORKER] Redis error:", err.message);
});

const worker = new Worker(
    "challenge-expiry",
    async (job) => {
        if (job.name === "expire") {
            await expireChallengeJob(job.data.challengeId);
        }
    },
    {
        connection: bullConn,
        concurrency: 3
    }
);

worker.on("completed", job => {
    console.log(`✅ [CHALLENGE WORKER] Job ${job.id} completed`);
});

worker.on("failed", (job, err) => {
    console.error(`❌ [CHALLENGE WORKER] Job ${job?.id} failed:`, err.message);
});

console.log("⚔️  [CHALLENGE WORKER] Running and waiting for expiry jobs...");
