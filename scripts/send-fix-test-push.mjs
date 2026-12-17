import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import User from "../models/userModel.js";
import { sendAIPCNotification } from "../services/retentionEngine.js";

await mongoose.connect(process.env.MONGO_URI);
const u = await User.findOne({ name: /sk nasim/i }).select("_id name").lean();
if (!u) {
    console.log("User not found");
    process.exit(1);
}
const ok = await sendAIPCNotification(
    u._id,
    "AIPC Push Fixed",
    "Tap korle notification screen khulbe. Play Store app use koro — Expo Go te push kaj kore na.",
    {
        type: "system",
        route: "/(tabs)/notifications",
        link: "/(tabs)/notifications",
    },
);
console.log("Sent:", ok, "to", u.name);
process.exit(ok ? 0 : 1);
