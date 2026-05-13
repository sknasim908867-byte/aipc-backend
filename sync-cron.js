import Redis from "ioredis";
import fetch from "node-fetch";
import cron from "node-cron";
import dotenv from "dotenv";
dotenv.config();

const redis = new Redis(process.env.REDIS_URL, {
  tls: {},
  password: process.env.REDIS_TOKEN,
});

// 🔁 KV → Redis sync
async function syncKVtoRedis() {
  console.log("🔁 Syncing KV → Redis ...");
  try {
    const res = await fetch(`${process.env.CLOUDFLARE_KV_URL}/?list=true`);
    const kvData = await res.json();

    if (!kvData.keys?.length) {
      console.log("⚠️ No KV data found");
      return;
    }

    for (const { key, value } of kvData.keys) {
      await redis.set(key, value);
      console.log(`✅ KV→Redis synced: ${key}`);
    }
  } catch (err) {
    console.error("❌ KV→Redis sync failed:", err);
  }
}

// 🔁 Redis → KV sync
async function syncRedisToKV() {
  console.log("🔁 Syncing Redis → KV ...");
  try {
    const redisKeys = await redis.keys("*");
    if (!redisKeys.length) {
      console.log("⚠️ No Redis keys found");
      return;
    }

    for (const key of redisKeys) {
      const value = await redis.get(key);
      await fetch(`${process.env.CLOUDFLARE_KV_URL}/?mirror=true&key=${key}&value=${encodeURIComponent(value)}`);
      console.log(`✅ Redis→KV synced: ${key}`);
    }
  } catch (err) {
    console.error("❌ Redis→KV sync failed:", err);
  }
}

// 🕒 Run both directions every 12 hours
cron.schedule("0 */12 * * *", async () => {
  console.log("\n🕒 Running full bi-directional cache sync...");
  await syncKVtoRedis();
  await syncRedisToKV();
  console.log("✅ Full sync complete at", new Date().toLocaleString());
});

console.log("🚀 Auto-sync cron running every 12 hours");

