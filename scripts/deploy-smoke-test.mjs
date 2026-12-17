#!/usr/bin/env node
/**
 * Post-deploy smoke test — run on VPS: node scripts/deploy-smoke-test.mjs
 */
import { readFileSync } from "fs";
import { isRedisReady } from "../config/redis.js";
import { aiLimiter } from "../middleware/aiRateLimit.js";
import {
    studyJourneyDashboardKey,
    resultsDashboardKey,
    getCachedStudyJourneyDashboard,
    setCachedStudyJourneyDashboard,
    invalidateStudyJourneyDashboard,
} from "../services/dashboardResponseCache.js";

async function waitForRedis(maxMs = 10000) {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
        if (isRedisReady()) return true;
        await new Promise((r) => setTimeout(r, 250));
    }
    return isRedisReady();
}

const supportSrc = readFileSync(new URL("../routes/support.js", import.meta.url), "utf8");
const hasSyncGzip = /\b(gunzipSync|gzipSync)\b/.test(supportSrc);

console.log("1. aiLimiter loaded:", typeof aiLimiter === "function");
console.log("2. dashboard keys:", studyJourneyDashboardKey("u1"), resultsDashboardKey("u1", "hi"));
console.log("3. support.js sync gzip:", hasSyncGzip ? "FAIL" : "OK (async only)");

const redisReady = await waitForRedis();
console.log("4a. Redis ready:", redisReady);
const testPayload = { enabled: true, test: true, ts: Date.now() };
await setCachedStudyJourneyDashboard("smoke-test-user", testPayload);
const hit = await getCachedStudyJourneyDashboard("smoke-test-user");
const cacheOk = redisReady && hit?.test === true && hit?.enabled === true;
console.log("4b. Redis dashboard cache round-trip:", cacheOk ? "OK" : "FAIL");
await invalidateStudyJourneyDashboard("smoke-test-user");

const base = process.env.SMOKE_BASE_URL || "http://127.0.0.1:5000";
let got429 = false;
let lastCode = 0;
for (let i = 1; i <= 12; i++) {
    const res = await fetch(`${base}/api/v1/ai/mcq-quote`);
    lastCode = res.status;
    if (res.status === 429) {
        const body = await res.json().catch(() => ({}));
        got429 = body?.code === "AI_RATE_LIMIT" || /rate limit/i.test(body?.error || "");
        console.log(`5. AI rate limit hit on request ${i}:`, res.status, body?.code || body?.error?.slice(0, 60));
        break;
    }
}
if (!got429) {
    console.log("5. AI rate limit: WARN — no 429 in 12 requests (last HTTP", lastCode + ")");
}

const pass = got429 && !hasSyncGzip && cacheOk;
console.log(pass ? "\n✅ SMOKE PASS" : "\n⚠️ SMOKE PARTIAL — check warnings above");
process.exit(pass ? 0 : 1);
