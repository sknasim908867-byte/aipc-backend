import mongoose from "mongoose";
import dotenv from "dotenv";
import { createClient } from "redis";
import path from "path";
import fs from "fs";

// Load correct .env path
const prodEnv = "/var/www/aipc/.env";
const devEnv = path.join(process.cwd(), ".env");
const envPath = fs.existsSync(prodEnv) ? prodEnv : devEnv;
dotenv.config({ path: envPath });

// Try importing models (Ignore errors if files don't exist yet)
let QuestionBank, Result;
try {
    QuestionBank = (await import("../models/questionBankModel.js")).default;
    Result = (await import("../models/resultModel.js")).default;
} catch (e) {
    console.log("ℹ️ Legacy models not found, skipping specific cleanups.");
}

const cleanSystem = async () => {
    try {
        if (!process.env.MONGO_URI) {
            throw new Error("❌ MONGO_URI is missing in .env file");
        }

        console.log("🔥 Connecting to MongoDB...");
        await mongoose.connect(process.env.MONGO_URI);
        console.log("✅ MongoDB Connected");

        // 1. Clean TitanDB Core Collections (Critical for Test Fix)
        console.log("🧹 Cleaning TitanDB Collections (Users, Outbox)...");
        try {
            const users = await mongoose.connection.collection("users").deleteMany({});
            const outbox = await mongoose.connection.collection("outboxes").deleteMany({});
            // const syncQ = await mongoose.connection.collection("syncqueues").deleteMany({}); // If used in older version
            
            console.log(`   - Deleted ${users.deletedCount} Users`);
            console.log(`   - Deleted ${outbox.deletedCount} Outbox Events`);
        } catch (err) {
            console.warn("   ⚠️ TitanDB collections might be empty or missing.");
        }

        // 2. Clean Question Bank & Results (Legacy Support)
        if (QuestionBank && Result) {
            console.log("🧹 Cleaning Question Banks & Results...");
            await QuestionBank.deleteMany({});
            await Result.deleteMany({});
            console.log("   ✅ Legacy Data Cleaned");
        }

        // 3. Redis Clean
        if (process.env.REDIS_HOST) {
            console.log("🔥 Connecting to Redis...");
            const redis = createClient({
                url: `redis://${process.env.REDIS_HOST}:${process.env.REDIS_PORT}`,
                password: process.env.REDIS_PASSWORD
            });

            redis.on('error', (err) => console.error('   Redis Client Error (Skipping flush)', err.message));

            try {
                await redis.connect();
                console.log("   Flushing Redis...");
                await redis.flushAll();
                await redis.disconnect();
                console.log("   ✅ Redis Cleaned");
            } catch (redisErr) {
                console.warn("   ⚠️ Redis Flush Failed:", redisErr.message);
            }
        } else {
            console.log("⚠️ Redis credentials not found, skipping Redis clean.");
        }

        console.log("\n🎉 SYSTEM RESET COMPLETE! Ready for fresh tests.");
        process.exit(0);
    } catch (e) {
        console.error("\n❌ Critical Error during Reset:", e);
        process.exit(1);
    }
}

cleanSystem();
