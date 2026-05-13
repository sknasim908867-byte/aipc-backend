import dotenv from 'dotenv';
import admin from 'firebase-admin';

// .env লোড করা হচ্ছে
dotenv.config();

console.log("\n🧪 STARTING FIREBASE CONNECTION TEST (ESM MODE)...");

async function testConnection() {
    try {
        // ১. .env থেকে ক্রেডেনশিয়াল লোড
        const rawConfig = process.env.FIREBASE_SERVICE_ACCOUNT;
        
        if (!rawConfig) {
            throw new Error("❌ .env file not found or FIREBASE_SERVICE_ACCOUNT missing!");
        }
        
        console.log("✅ Step 1: Environment variable found.");

        // ২. JSON পার্সিং ক্লিনআপ
        let cleanJson = rawConfig.trim();
        // যদি শুরুতে বা শেষে সিঙ্গেল বা ডবল কোট থাকে, তা ক্লিন করা হচ্ছে
        if ((cleanJson.startsWith("'") && cleanJson.endsWith("'")) || 
            (cleanJson.startsWith('"') && cleanJson.endsWith('"'))) {
            cleanJson = cleanJson.slice(1, -1);
        }

        const serviceAccount = JSON.parse(cleanJson);
        console.log("✅ Step 2: JSON Parsing successful.");

        // ৩. ফায়ারবেস ইনিশিয়ালাইজ করা
        if (!admin.apps.length) {
            admin.initializeApp({
                credential: admin.credential.cert(serviceAccount)
            });
        }
        console.log("✅ Step 3: Firebase App Initialized.");

        // ৪. আসল কানেকশন টেস্ট
        console.log("⏳ Step 4: Pinging Google Servers to list users...");
        
        const listUsersResult = await admin.auth().listUsers(1);
        console.log("\n🎉 CONGRATULATIONS! SERVER IS CONNECTED TO FIREBASE!");
        console.log("🟢 The credentials are working perfectly.");
        process.exit(0);

    } catch (error) {
        console.error("\n🚫 CONNECTION FAILED!");
        console.error("❌ Error Message:", error.message);
        
        if (error.message.includes("JSON")) {
            console.error("👉 Tip: Your .env JSON format is likely broken. Check for extra quotes or spaces.");
        }
        process.exit(1);
    }
}

testConnection();
