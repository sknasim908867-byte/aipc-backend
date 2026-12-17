/** Direct FCM send test — node scripts/test-fcm-direct.mjs [userName] */
import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import admin from "../config/firebase.js";
import User from "../models/userModel.js";
import { collectFcmTokensFromLeanUser } from "../services/pushNotification.js";

const name = process.argv[2] || "Sk Nasim";
await mongoose.connect(process.env.MONGO_URI);
const u = await User.findOne({ name: new RegExp(name, "i") })
    .select("+fcmToken +fcmTokens name notificationPrefs")
    .lean();

if (!u) {
    console.log("User not found");
    process.exit(1);
}

const tokens = collectFcmTokensFromLeanUser(u);
console.log("User:", u.name);
console.log("notificationPrefs:", JSON.stringify(u.notificationPrefs));
console.log("Tokens:", tokens.length);

for (const token of tokens) {
    console.log("\nSending to:", token.slice(0, 30) + "...");
    try {
        const result = await admin.messaging().send({
            token,
            data: {
                title: "AIPC Direct Test",
                message: "If you see this, FCM works! Tap to open app.",
                type: "system",
                link: "/(tabs)/notifications",
                route: "/(tabs)/notifications",
                channelId: "aipc-default",
            },
            android: { priority: "high" },
        });
        console.log("SUCCESS messageId:", result);
    } catch (err) {
        console.log("FAILED:", err.code, err.message);
    }
}
process.exit(0);
