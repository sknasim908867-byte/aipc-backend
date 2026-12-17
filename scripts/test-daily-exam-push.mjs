import "dotenv/config";
import mongoose from "mongoose";
import { runDailyExamPersonalizedPush } from "../services/dailyExamPushService.js";

const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
if (!uri) {
    console.error("No MONGODB_URI");
    process.exit(1);
}
await mongoose.connect(uri);
const r = await runDailyExamPersonalizedPush({ limit: 20 });
console.log(JSON.stringify(r, null, 2));
await mongoose.disconnect();
