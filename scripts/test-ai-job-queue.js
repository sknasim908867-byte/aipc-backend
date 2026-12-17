/**
 * Smoke test — AI job queue enqueue + status (no AI providers called).
 * Run: node scripts/test-ai-job-queue.js
 */
import "dotenv/config";
import {
    AI_JOB_NAMES,
    enqueueAiJob,
    getAiJobById,
    getAiJobQueue,
    normalizeJobState,
} from "../queues/aiJobQueue.js";

async function main() {
    const queue = getAiJobQueue();
    if (!queue) {
        console.log("[test-ai-job-queue] SKIP — Redis not configured.");
        process.exit(0);
    }

    const userId = "test-user-smoke";
    const job = await enqueueAiJob(
        AI_JOB_NAMES.DIAGNOSTIC,
        { userId, targetExam: "TEST", outputLanguage: "English" },
        { jobId: `smoke-${Date.now()}` },
    );

    const fetched = await getAiJobById(job.id);
    if (!fetched) throw new Error("getAiJobById returned null");

    const state = normalizeJobState(await fetched.getState());
    console.log("[test-ai-job-queue] OK", {
        jobId: String(job.id),
        name: fetched.name,
        status: state,
        userId: fetched.data?.userId,
    });

    await fetched.remove().catch(() => {});
    await queue.close().catch(() => {});
    process.exit(0);
}

main().catch((err) => {
    console.error("[test-ai-job-queue] FAIL:", err?.message || err);
    process.exit(1);
});
