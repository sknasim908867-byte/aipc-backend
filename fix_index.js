import mongoose from "mongoose";
import dotenv from "dotenv";
import Result from "./models/Result.js";

dotenv.config();

const fixIndexes = async () => {
    try {
        console.log("⏳ Connecting to MongoDB...");
        await mongoose.connect(process.env.MONGO_URI);
        console.log("✅ Connected!");

        console.log("🛠️ Dropping old indexes...");
        
        // সব ইনডেক্স ফেলে দেবে (যাতে Mongoose নতুন করে ফ্রেশ ইনডেক্স বানাতে পারে)
        await Result.collection.dropIndexes();
        
        console.log("✅ All old indexes cleared! Warning should be gone.");
        process.exit();

    } catch (error) {
        console.error("❌ Error:", error.message);
        process.exit(1);
    }
};

fixIndexes();
