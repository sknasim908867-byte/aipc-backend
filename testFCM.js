/**
 * FCM "missile test" — pulls one recent user's FCM token from MongoDB and sends a real push.
 * Run from the backend folder:  node testFCM.js
 *
 * Requires: MONGO_URI, FIREBASE_SERVICE_ACCOUNT (same as production).
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import User from "./models/userModel.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, ".env") });

const MONGO_URI = typeof process.env.MONGO_URI === "string" ? process.env.MONGO_URI.trim() : "";

async function main() {
    if (!MONGO_URI) {
        console.error("❌ MONGO_URI is missing. Set it in .env");
        process.exit(1);
    }

    await mongoose.connect(MONGO_URI, {
        maxPoolSize: 5,
        minPoolSize: 1,
        serverSelectionTimeoutMS: 15000,
        socketTimeoutMS: 45000,
        connectTimeoutMS: 15000,
        heartbeatFrequencyMS: 15000,
        maxIdleTimeMS: 30000,
    });
    console.log("✅ MongoDB connected");

    const user = await User.findOne({
        fcmToken: { $exists: true, $nin: [null, ""] },
    })
        .sort({ lastActive: -1 })
        .select("+fcmToken name email userId lastActive")
        .lean();

    if (!user?.fcmToken) {
        console.error("❌ No user with a stored fcmToken found.");
        await mongoose.disconnect().catch(() => {});
        process.exit(1);
    }

    const fcmToken = String(user.fcmToken).trim();
    console.log("👤 Target user:", {
        userId: user.userId,
        email: user.email,
        name: user.name,
        lastActive: user.lastActive,
    });
    console.log("🔍 Target Token:", fcmToken);
    console.log("🔍 Token length:", fcmToken.length, "| prefix:", fcmToken.slice(0, 24) + "…");

    const { default: admin } = await import("./config/firebase.js");

    const message = {
        token: fcmToken,
        notification: {
            title: "TITAN TEST",
            body: "FCM is working perfectly!",
        },
        android: {
            priority: "high",
            notification: {
                channelId: "default",
                defaultSound: true,
            },
        },
        data: {
            type: "system",
            click_action: "FLUTTER_NOTIFICATION_CLICK",
        },
    };

    try {
        const messageId = await admin.messaging().send(message);
        console.log("✅ FCM send OK — message ID:", messageId);
    } catch (err) {
        const code = err?.code ?? err?.errorInfo?.code ?? "UNKNOWN_CODE";
        const msg = err?.message ?? String(err);
        console.error("❌ FCM send FAILED");
        console.error("   code:", code);
        console.error("   message:", msg);
        if (err?.errorInfo) {
            console.error("   errorInfo:", JSON.stringify(err.errorInfo, null, 2));
        }
        process.exitCode = 1;
    } finally {
        await mongoose.disconnect().catch(() => {});
        console.log("🔌 MongoDB disconnected");
    }
}

main().catch((e) => {
    console.error("💥 Unhandled error:", e?.message || e);
    process.exit(1);
});
