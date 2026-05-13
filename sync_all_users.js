/**
 * 🚀 TITAN DATA MIGRATOR (Mongo -> Oracle)
 * এটি মঙ্গোডিবির সব ইউজারকে ধরে ওরাকলে পাঠিয়ে দেবে।
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { execute, initOracle } from './config/oracle.js';

dotenv.config();

const migrate = async () => {
    try {
        console.log("🔌 1. Connecting to Databases...");
        await mongoose.connect(process.env.MONGO_URI);
        await initOracle(1, 1000);

        console.log("🔍 2. Fetching users from MongoDB...");
        const users = await mongoose.connection.db.collection('users').find({}).toArray();
        console.log(`📊 Found ${users.length} users in MongoDB.`);

        if (users.length === 0) {
            console.log("⏹️ No users to migrate.");
            process.exit(0);
        }

        console.log("⚡ 3. Starting Oracle Sync...");
        let successCount = 0;

        for (const user of users) {
            // ওরাকলের নতুন ফিক্সড বাইন্ড ভেরিয়েবল
            const binds = {
                b_id: String(user.userId || user._id),
                b_name: String(user.fullName || user.name || "User").substring(0, 100),
                b_email: String(user.email).toLowerCase(),
                b_phone: String(user.phone || "N/A").substring(0, 20)
            };

            const sql = `
                INSERT INTO users (id, name, email, phone, created_at)
                VALUES (:b_id, :b_name, :b_email, :b_phone, SYSDATE)
            `;

            try {
                await execute(sql, binds, { autoCommit: true });
                console.log(`   ✅ Synced: ${binds.b_email}`);
                successCount++;
            } catch (err) {
                if (err.message.includes("ORA-00001")) {
                    console.log(`   ℹ️ Already exists: ${binds.b_email}`);
                } else {
                    console.error(`   ❌ Failed: ${binds.b_email} -> ${err.message}`);
                }
            }
        }

        console.log(`\n🎉 Migration Finished! Total Synced: ${successCount}`);

    } catch (err) {
        console.error("🔥 Migration Crash:", err.message);
    } finally {
        await mongoose.disconnect();
        process.exit(0);
    }
};

migrate();
