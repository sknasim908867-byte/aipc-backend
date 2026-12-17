/**
 * Smoke test: inbox Redis cache key + invalidateInboxCache.
 * Usage on server:
 *   cd ~/aipc-backend && node scripts/test-inbox-cache.mjs
 *   cd ~/aipc-backend && node scripts/test-inbox-cache.mjs <mongoUserId>
 */
import dotenv from "dotenv";
import redis, { isRedisReady } from "../config/redis.js";
import { invalidateInboxCache } from "../controllers/messageController.js";

dotenv.config();

const INBOX_CACHE_TTL_SEC = 45;
const inboxCacheKey = (userId) => `aipc:inbox:v1:${String(userId)}`;

async function waitRedis(ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (isRedisReady()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function main() {
  const userId = process.argv[2]?.trim() || "507f1f77bcf86cd799439011";
  console.log("=== Inbox cache smoke ===");

  const redisOk = await waitRedis();
  console.log("Redis ready:", redisOk);
  if (!redisOk) {
    console.log("SKIP: Redis offline (cache degrades to Mongo only)");
    process.exit(0);
  }

  const key = inboxCacheKey(userId);
  const sample = [{ user: { _id: userId }, lastMessage: null, unreadCount: 0 }];
  await redis.setex(key, INBOX_CACHE_TTL_SEC, JSON.stringify(sample));
  const hit = await redis.get(key);
  const ttl = await redis.ttl(key);
  console.log("SETEX + GET:", hit ? "ok" : "fail", "TTL:", ttl, "(expect ~45)");

  invalidateInboxCache(userId);
  await new Promise((r) => setTimeout(r, 80));
  const afterDel = await redis.get(key);
  console.log("invalidateInboxCache:", afterDel == null ? "ok" : "fail");

  console.log("=== DONE ===");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
