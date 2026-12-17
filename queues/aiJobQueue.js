/**
 * Shared BullMQ queue for AI background jobs (MCQ generation, onboarding diagnostic).
 */
import { Queue } from "bullmq";
import { createBullMQConnection } from "../config/redis.js";

export const AI_JOB_QUEUE_NAME = "ai-jobs";

export const AI_JOB_NAMES = {
    MCQ: "ai-mcq-generate",
    DIAGNOSTIC: "ai-diagnostic-generate",
};

/** Default job retention — keep recent results for client polling / debugging. */
const DEFAULT_JOB_OPTS = {
    removeOnComplete: { age: 3600, count: 200 },
    removeOnFail: { age: 86_400, count: 500 },
    attempts: 2,
    backoff: { type: "exponential", delay: 5000 },
    // Large MCQ jobs (200 Q) can run 20–40+ minutes with waterfall + critic
    timeout: Math.max(600_000, Number(process.env.AI_JOB_TIMEOUT_MS) || 900_000),
};

let bullConnection = null;
let aiJobQueue = null;

function initQueue() {
    if (aiJobQueue) return aiJobQueue;

    try {
        bullConnection = createBullMQConnection();
        if (!bullConnection) return null;

        let lastErrLog = 0;
        bullConnection.on("error", (err) => {
            const now = Date.now();
            if (now - lastErrLog > 60_000) {
                lastErrLog = now;
                console.warn("[AI-JOB-QUEUE] Redis error (will retry):", err?.message || err);
            }
        });

        aiJobQueue = new Queue(AI_JOB_QUEUE_NAME, { connection: bullConnection });
        return aiJobQueue;
    } catch (err) {
        console.warn("[AI-JOB-QUEUE] Init failed:", err?.message || err);
        return null;
    }
}

/** Dedicated Redis connection for BullMQ (queues + workers). */
export function getAiJobConnection() {
    if (!bullConnection) initQueue();
    return bullConnection;
}

/** Lazy singleton Queue instance. Returns null when Redis is unavailable. */
export function getAiJobQueue() {
    return initQueue();
}

export function isAiJobQueueEnabled() {
    if (process.env.AI_JOBS_SYNC === "1") return false;
    return Boolean(getAiJobQueue());
}

/**
 * @param {string} name — AI_JOB_NAMES.MCQ | AI_JOB_NAMES.DIAGNOSTIC
 * @param {object} data — must include userId
 * @param {object} [opts]
 */
export async function enqueueAiJob(name, data, opts = {}) {
    const queue = getAiJobQueue();
    if (!queue) {
        throw new Error("AI job queue unavailable (Redis not configured).");
    }

    const userId = String(data?.userId || opts.userId || "");
    if (!userId) {
        throw new Error("enqueueAiJob requires userId in job data.");
    }

    return queue.add(name, { ...data, userId }, {
        ...DEFAULT_JOB_OPTS,
        ...opts,
    });
}

/** Fetch job by id for status polling. */
export async function getAiJobById(jobId) {
    const queue = getAiJobQueue();
    if (!queue || !jobId) return null;
    return queue.getJob(String(jobId));
}

/** Map BullMQ state → API-friendly status string. */
export function normalizeJobState(state) {
    const s = String(state || "unknown");
    if (s === "waiting" || s === "delayed" || s === "paused") return "queued";
    if (s === "active") return "processing";
    return s;
}
