/**
 * Verifies BullMQ can block on BZPOPMIN without commandTimeout killing the worker.
 * Run: node scripts/test-bullmq-blocking.js
 */
import "dotenv/config";
import { createBullMQConnection } from "../config/redis.js";

const WAIT_MS = 12_000;

async function main() {
    const redis = createBullMQConnection();
    if (!redis) {
        console.error("[test-bullmq-blocking] FAIL — no Redis connection");
        process.exit(1);
    }

    const key = `bullmq-block-test:${Date.now()}`;
    const started = Date.now();

    try {
        await Promise.race([
            redis.bzpopmin(key, 0).then(() => "popped"),
            new Promise((resolve) => {
                setTimeout(() => resolve("blocked-ok"), WAIT_MS);
            }),
        ]);

        const elapsed = Date.now() - started;
        if (elapsed < WAIT_MS - 2000) {
            throw new Error(`Blocking ended too early (${elapsed}ms) — commandTimeout may be set`);
        }

        console.log("[test-bullmq-blocking] PASS", {
            elapsedMs: elapsed,
            message: "BZPOPMIN blocked without Command timed out",
        });
        process.exit(0);
    } catch (err) {
        const msg = String(err?.message || err);
        if (/command timed out/i.test(msg)) {
            console.error("[test-bullmq-blocking] FAIL — commandTimeout still breaking BullMQ");
            process.exit(1);
        }
        console.error("[test-bullmq-blocking] FAIL:", msg);
        process.exit(1);
    } finally {
        try {
            redis.disconnect();
        } catch (_) { /* ignore */ }
    }
}

main();
