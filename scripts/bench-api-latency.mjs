#!/usr/bin/env node
/**
 * Latency bench — L0 nginx vs L1 Node vs cold miss.
 * Run on Server 1: node scripts/bench-api-latency.mjs
 */
import dotenv from "dotenv";
import { SPIKE_PUBLIC_PATHS, WATERFALL_LATENCY_TARGETS } from "../config/waterfall-cache.config.js";

dotenv.config();

const HOST = process.env.BENCH_HOST || "api.aipcportal.in";
const NODE_BASE = `http://127.0.0.1:${process.env.PORT || 5000}`;
const NGINX_BASE = "https://127.0.0.1";
const ROUNDS = Number(process.env.BENCH_ROUNDS) || 50;

const PATHS = SPIKE_PUBLIC_PATHS.filter((p) => !p.includes("health"));

function pct(sorted, p) {
    const i = Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * p)));
    return sorted[i];
}

async function benchUrl(label, url, headers = {}) {
    const times = [];
    let xCache = "-";
    let xCacheStatus = "-";
    for (let i = 0; i < ROUNDS; i++) {
        const t0 = performance.now();
        try {
            const r = await fetch(url, { headers });
            await r.text();
            times.push(performance.now() - t0);
            if (i === ROUNDS - 1) {
                xCache = r.headers.get("x-cache") || "-";
                xCacheStatus = r.headers.get("x-cache-status") || "-";
            }
        } catch (e) {
            times.push(NaN);
        }
    }
    const ok = times.filter((t) => Number.isFinite(t));
    ok.sort((a, b) => a - b);
    if (!ok.length) {
        console.log(`  ${label}: FAILED`);
        return;
    }
    const p50 = pct(ok, 0.5).toFixed(2);
    const p95 = pct(ok, 0.95).toFixed(2);
    const min = ok[0].toFixed(2);
    console.log(
        `  ${label.padEnd(28)} min=${min}ms p50=${p50}ms p95=${p95}ms  X-Cache=${xCache} nginx=${xCacheStatus}`,
    );
}

console.log(`=== API latency bench (${ROUNDS} rounds) — targets L0<${WATERFALL_LATENCY_TARGETS.nginxHit}ms L1<${WATERFALL_LATENCY_TARGETS.nodeL1}ms ===`);

for (const path of PATHS) {
    const clean = path.split("?")[0];
    console.log(`\n${clean}`);
    await benchUrl("Node direct (L1)", `${NODE_BASE}${path}`);
    await benchUrl("nginx loopback (L0)", `${NGINX_BASE}${clean}`, { Host: HOST });
}

console.log("\n=== Done — warm first: bash warm-api-spike.sh 2000 ===");
process.exit(0);
