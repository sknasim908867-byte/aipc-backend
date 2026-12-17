#!/usr/bin/env node
/**
 * Pre-warm hybrid cache stack before a traffic spike (~20k users):
 *   L0 nginx SSD → L1 superCache Map → L2 Redis → L3 Mongo
 */
import dotenv from "dotenv";
import redis, { isRedisReady } from "../config/redis.js";
import { SPIKE_PUBLIC_PATHS } from "../config/waterfall-cache.config.js";

dotenv.config();

const PORT = Number(process.env.PORT) || 5000;
const BASE = `http://127.0.0.1:${PORT}`;

async function warmPath(path, pass) {
    const t0 = Date.now();
    try {
        const r = await fetch(`${BASE}${path}`);
        const cacheHdr = r.headers.get("x-cache") || "-";
        const body = await r.text();
        const ok = r.ok && (/quick/.test(path) || /"success"\s*:\s*true/.test(body));
        console.log(
            `  [${pass}] ${path} → ${r.status} ${Date.now() - t0}ms X-Cache:${cacheHdr} ${ok ? "ok" : "warn"}`,
        );
        return ok;
    } catch (e) {
        console.log(`  [${pass}] ${path} → err ${e?.message || e}`);
        return false;
    }
}

async function redisKeySample(pattern, label) {
    if (!isRedisReady()) {
        console.log(`  Redis ${label}: offline`);
        return;
    }
    try {
        const [, keys] = await redis.scan("0", "MATCH", pattern, "COUNT", 200);
        const count = keys?.length || 0;
        const sample = (keys || []).slice(0, 3).join(", ") || "(none)";
        console.log(`  Redis ${label}: ${count} key(s) — ${sample}`);
    } catch (e) {
        console.log(`  Redis ${label}: scan failed ${e?.message}`);
    }
}

console.log("=== Hybrid public cache warm (Node L1+L2 + config Redis) ===");

for (const path of SPIKE_PUBLIC_PATHS) {
    await warmPath(path, 1);
}
for (const path of SPIKE_PUBLIC_PATHS) {
    await warmPath(path, 2);
}

await redisKeySample("sc:g:*bootstrap*", "superCache bootstrap");
await redisKeySample("sc:g:*ads*", "superCache ads/settings");
await redisKeySample("sc:g:*feed*", "superCache feed");
await redisKeySample("titan:config:v1:*", "config L2");

console.log("=== Hybrid warm done ===");
process.exit(0);
