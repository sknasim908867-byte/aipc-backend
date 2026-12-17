/**
 * ======================================================================================
 * 🤖 AI JOB WORKER (BullMQ)
 * ======================================================================================
 * Processes ai-mcq-generate and ai-diagnostic-generate jobs off the HTTP thread.
 * Start alongside the main server: node workers/aiJobWorker.js
 * ======================================================================================
 */

import "dotenv/config";
import mongoose from "mongoose";
import { Worker } from "bullmq";
import { MAIN_POOL_OPTIONS } from "../config/db.js";
import { createBullMQConnection } from "../config/redis.js";
import {
    AI_JOB_QUEUE_NAME,
    AI_JOB_NAMES,
} from "../queues/aiJobQueue.js";
import { runMcqGenerateJob } from "../services/aiMcqJobProcessor.js";
import { runDiagnosticGenerateJob } from "../services/aiDiagnosticJobProcessor.js";

const mongoUri = process.env.MONGO_URI;
if (!mongoUri) {
    console.warn("⚠️ [AI JOB WORKER] MONGO_URI missing — exiting.");
    process.exit(1);
}

await mongoose.connect(mongoUri, MAIN_POOL_OPTIONS);
console.log("✅ [AI JOB WORKER] MongoDB connected");

const bullConn = createBullMQConnection();
if (!bullConn) {
    console.warn("⚠️ [AI JOB WORKER] No Redis configured — exiting.");
    process.exit(0);
}

bullConn.on("error", (err) => {
    console.warn("⚠️ [AI JOB WORKER] Redis error:", err?.message || err);
});

const worker = new Worker(
    AI_JOB_QUEUE_NAME,
    async (job) => {
        if (job.name === AI_JOB_NAMES.MCQ) {
            return runMcqGenerateJob(job.data, job);
        }
        if (job.name === AI_JOB_NAMES.DIAGNOSTIC) {
            return runDiagnosticGenerateJob(job.data);
        }
        throw new Error(`Unknown AI job name: ${job.name}`);
    },
    {
        connection: bullConn,
        concurrency: Math.max(1, Math.min(3, Number(process.env.AI_JOB_WORKER_CONCURRENCY) || 2)),
        // 200 MCQ ≈ 18+ batches + critic — needs well above 10 min
        lockDuration: Math.max(
            600_000,
            Number(process.env.AI_JOB_LOCK_MS) || 900_000,
        ),
        stalledInterval: Math.max(
            120_000,
            Number(process.env.AI_JOB_STALLED_INTERVAL_MS) || 300_000,
        ),
    },
);

worker.on("completed", (job) => {
    console.log(`✅ [AI JOB WORKER] Job ${job.id} (${job.name}) completed`);
});

worker.on("failed", (job, err) => {
    console.error(`❌ [AI JOB WORKER] Job ${job?.id} (${job?.name}) failed:`, err?.message || err);
});

worker.on("error", (err) => {
    console.error("❌ [AI JOB WORKER] Worker error:", err?.message || err);
});

console.log("🤖 [AI JOB WORKER] Running — listening for AI jobs…");
