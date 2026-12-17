import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import User from "../models/userModel.js";

const name = process.argv[2] || "Sk Nasim";
await mongoose.connect(process.env.MONGO_URI);
const u = await User.findOne({ name: new RegExp(name, "i") })
    .select("+fcmToken +fcmTokens name email userId")
    .lean();
if (!u) {
    console.log("User not found:", name);
    process.exit(1);
}
console.log("User:", u.name, String(u._id));
console.log("legacy fcmToken:", u.fcmToken || "(empty)");
console.log("fcmTokens map:", JSON.stringify(u.fcmTokens, null, 2));
const tokens = [];
if (u.fcmToken) tokens.push({ src: "legacy", token: u.fcmToken });
if (u.fcmTokens && typeof u.fcmTokens === "object") {
    for (const [k, v] of Object.entries(u.fcmTokens)) {
        if (v) tokens.push({ src: k, token: String(v) });
    }
}
for (const t of tokens) {
    const tok = t.token;
    const isExpo = /^ExponentPushToken/i.test(tok);
    const isFcm = /^[a-zA-Z0-9_:-]{100,}$/.test(tok) && !isExpo;
    console.log("---", t.src, "expo=", isExpo, "looksFcm=", isFcm, "len=", tok.length);
    console.log("   ", tok.slice(0, 60) + "...");
}
process.exit(0);
