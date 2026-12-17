#!/usr/bin/env node
/**
 * Production rate-limit audit — run on VPS:
 *   cd /home/ubuntu/aipc-backend && node scripts/test-ai-rate-limits.mjs
 */
import "dotenv/config";
import jwt from "jsonwebtoken";
import { isAiRateLimitExempt } from "../middleware/aiRateLimit.js";

const BASE = process.env.SMOKE_BASE_URL || "http://127.0.0.1:5000";
const JWT_SECRET = process.env.JWT_SECRET || process.env.JWT_SECRET_KEY;

const AI_GEN_MAX = Number(process.env.AI_RATE_LIMIT_MAX_PER_MIN) || 12;
const API_MAX = 3000;
const AUTH_MAX = 50;

function signTestUser() {
  const id = "000000000000000000000001";
  return jwt.sign({ id, _id: id, sub: id }, JWT_SECRET, { expiresIn: "5m" });
}

async function hit(path, { token, method = "GET" } = {}) {
  const url = `${BASE.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { method, headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, headers: res.headers };
}

function mockReq(method, url) {
  return { method, originalUrl: url, url };
}

async function main() {
  console.log("=== AIPC Rate Limit Report ===\n");
  console.log("Configured (code defaults + .env):");
  console.log(`  AI generate (POST /ai/generate-mcq, /ai/chat): ${AI_GEN_MAX} / minute / user`);
  console.log(`  AI exempt (no limit): GET /ai/status/*, mcq-quote, mcq-checkpoint, exam-intelligence`);
  console.log(`  General API (contacts, groups, etc.): ${API_MAX} / minute / user`);
  console.log(`  Auth routes: ${AUTH_MAX} / minute / IP`);
  console.log(`  Social posts: ${process.env.SOCIAL_POST_RL_BURST_MAX || 3}/min, ${process.env.SOCIAL_POST_RL_HOURLY_MAX || 10}/hour`);
  console.log(`  Feed uploads: ${process.env.SOCIAL_UPLOAD_RL_DAILY_MAX || 20}/day\n`);

  const exemptChecks = [
    ["GET", "/api/v1/ai/status/99"],
    ["GET", "/api/v1/ai/mcq-quote"],
    ["GET", "/ai/status/7"],
  ];
  console.log("isAiRateLimitExempt (middleware):");
  for (const [method, url] of exemptChecks) {
    console.log(`  ${method} ${url} → ${isAiRateLimitExempt(mockReq(method, url))}`);
  }
  console.log(`  POST /api/v1/ai/generate-mcq → ${isAiRateLimitExempt(mockReq("POST", "/api/v1/ai/generate-mcq"))}\n`);

  if (!JWT_SECRET) {
    console.warn("SKIP live HTTP tests — JWT_SECRET missing");
    process.exit(0);
  }

  const token = signTestUser();

  console.log("Live test A: 25× GET ai/status/0 (should stay < 429)…");
  let status429 = 0;
  let statusOther = 0;
  for (let i = 1; i <= 25; i++) {
    const r = await hit("/api/v1/ai/status/0", { token });
    if (r.status === 429) status429++;
    else statusOther++;
  }
  console.log(`  Result: 429=${status429}, other=${statusOther} ${status429 === 0 ? "✅ PASS" : "❌ FAIL"}\n`);

  console.log("Live test B: 25× GET ai/mcq-quote (exempt, should stay < 429)…");
  let quote429 = 0;
  for (let i = 1; i <= 25; i++) {
    const r = await hit("/api/v1/ai/mcq-quote?q=5", { token });
    if (r.status === 429) quote429++;
  }
  console.log(`  Result: 429 count=${quote429} ${quote429 === 0 ? "✅ PASS" : "❌ FAIL"}\n`);

  console.log(`Live test C: ${AI_GEN_MAX + 5}× POST ai/generate-mcq (expect 429 after ~${AI_GEN_MAX})…`);
  let gen429At = 0;
  let lastStatus = 0;
  for (let i = 1; i <= AI_GEN_MAX + 5; i++) {
    const r = await hit("/api/v1/ai/generate-mcq", {
      token,
      method: "POST",
    });
    lastStatus = r.status;
    if (r.status === 429) {
      gen429At = i;
      console.log(`  Request ${i}: 429 ${r.body?.code || r.body?.error || ""}`);
      break;
    }
  }
  if (gen429At) {
    const ok = gen429At >= AI_GEN_MAX && gen429At <= AI_GEN_MAX + 2;
    console.log(`  First 429 at request #${gen429At} (limit ${AI_GEN_MAX}) ${ok ? "✅ PASS" : "⚠️ CHECK"}`);
  } else {
    console.log(`  No 429 in ${AI_GEN_MAX + 5} tries (last HTTP ${lastStatus}) — may need auth body / wallet`);
  }

  console.log("\nLive test D: GET /social/messages/contacts (apiLimiter 3000/min)…");
  const contacts = await hit("/api/v1/social/messages/contacts", { token });
  console.log(`  HTTP ${contacts.status} ${contacts.status === 429 ? "❌ rate limited" : "✅ OK (not AI limiter)"}`);

  console.log("\n=== Done ===");
}

main().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});
