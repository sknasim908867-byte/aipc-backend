/** Clean invalid Expo push tokens from all users — node scripts/clean-invalid-fcm-tokens.mjs */
import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import User from "../models/userModel.js";
import { isValidFcmDeviceToken } from "../services/pushNotification.js";

await mongoose.connect(process.env.MONGO_URI);
const users = await User.find({
    $or: [
        { fcmToken: /^ExponentPushToken/i },
        { fcmToken: /^ExpoPushToken/i },
    ],
}).select("_id name fcmToken").lean();

let cleaned = 0;
for (const u of users) {
    await User.updateOne({ _id: u._id }, { $set: { fcmToken: null } });
    cleaned += 1;
    console.log("Cleared legacy expo token:", u.name);
}

const withMap = await User.find({ fcmTokens: { $exists: true, $ne: {} } })
    .select("_id name fcmTokens fcmToken")
    .lean();

for (const u of withMap) {
    const ft = u.fcmTokens;
    if (!ft || typeof ft !== "object") continue;
    const unset = {};
    let fixLegacy = false;
    for (const [k, v] of Object.entries(ft)) {
        if (!isValidFcmDeviceToken(v)) {
            unset[`fcmTokens.${k}`] = "";
            console.log("Remove bad map token:", u.name, k, String(v).slice(0, 30));
        }
    }
    if (!isValidFcmDeviceToken(u.fcmToken)) fixLegacy = true;
    const update = {};
    if (Object.keys(unset).length) update.$unset = unset;
    if (fixLegacy) update.$set = { ...(update.$set || {}), fcmToken: null };
    if (Object.keys(update).length) {
        await User.updateOne({ _id: u._id }, update);
        cleaned += 1;
    }
}

console.log("Done. Cleaned", cleaned, "user(s)");
process.exit(0);
