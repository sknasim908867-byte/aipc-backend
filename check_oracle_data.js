import { execute, initOracle } from './config/oracle.js';

const checkData = async () => {
    try {
        console.log("🔌 Connecting to Oracle...");
        await initOracle(1, 1000);

        // ১. মোট কতজন ইউজার আছে তার সংখ্যা দেখুন
        const countRes = await execute("SELECT COUNT(*) AS TOTAL FROM users");
        console.log(`📊 Total Users in Oracle: ${countRes.rows[0].TOTAL}`);

        // ২. শেষ ৫ জন ইউজারের ডিটেইলস দেখুন
        const userRes = await execute("SELECT id, name, email, created_at FROM users FETCH FIRST 5 ROWS ONLY");
        
        console.log("\n📋 Last 5 Registered Users:");
        console.table(userRes.rows);

    } catch (err) {
        console.error("❌ Error checking data:", err.message);
    } finally {
        process.exit(0);
    }
};

checkData();
