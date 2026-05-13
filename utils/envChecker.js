// utils/envChecker.js
import dotenv from "dotenv";
import mongoose from "mongoose";
import Redis from "ioredis";
import fetch from "node-fetch";

dotenv.config();

const requiredVars = [
  "PORT",
  "NODE_ENV",
  "MONGO_URI",
  "REDIS_URL",
  "REDIS_TOKEN",
  "CLOUDFLARE_KV_URL",
  "CF_ACCOUNT_ID",
  "CF_NAMESPACE_ID",
  "CF_API_TOKEN",
  "ORACLE_USER",
  "ORACLE_PASSWORD",
  "ORACLE_CONNECT",
  "ORACLE_WALLET_PATH"
];

async function checkEnvVars() {
  const missing = requiredVars.filter(
    (key) => !process.env[key] || process.env[key].trim() === ""
  );
  if (missing.length) {
    console.log(" Missing environment variables:\n");
    missing.forEach((key) => console.log(`    ${key}`));
    console.log("\n Fix .env before starting the server.\n");
    process.exit(1);
  }
  console.log(" All environment variables found.");
}

async function checkMongoDB() {
  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 4000 });
    console.log(" MongoDB: Connected ");
    await mongoose.disconnect();
  } catch (err) {
    console.log(" MongoDB connection failed:", err.message);
  }
}

async function checkRedis() {
  try {
    const redis = new Redis(process.env.REDIS_URL, {
      password: process.env.REDIS_TOKEN,
      tls: {},
      connectTimeout: 4000
    });
    await redis.ping();
    console.log(" Redis: Connected ");
    redis.disconnect();
  } catch (err) {
    console.log(" Redis connection failed:", err.message);
  }
}

async function checkCloudflareKV() {
  try {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/storage/kv/namespaces/${process.env.CF_NAMESPACE_ID}`,
      { headers: { Authorization: `Bearer ${process.env.CF_API_TOKEN}` } }
    );
    const data = await res.json();
    if (data && data.success !== false) {
      console.log(" Cloudflare KV: Connected ");
    } else {
      console.log(" Cloudflare KV API failed:", data.errors?.[0]?.message || "Unknown error");
    }
  } catch (err) {
    console.log(" Cloudflare KV connection failed:", err.message);
  }
}

export async function validateEnvironment() {
  console.log(" Validating environment and connections...\n");
  await checkEnvVars();
  await Promise.all([checkMongoDB(), checkRedis(), checkCloudflareKV()]);
  console.log("\n Environment validation complete.\n");
}

// Run directly if executed via CLI
if (import.meta.url === `file://${process.argv[1]}`) {
  validateEnvironment();
}

