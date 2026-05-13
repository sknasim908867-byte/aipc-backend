// check_columns.js
import { execute, initOracle } from './config/oracle.js';

const check = async () => {
    await initOracle();
    console.log("🔍 Checking columns for 'USERS' table...");
    
    // ওরাকল মেটাডাটা থেকে কলামের নাম আনা
    const sql = `
        SELECT column_name, data_type 
        FROM user_tab_columns 
        WHERE table_name = 'USERS'
    `;
    
    try {
        const result = await execute(sql);
        console.log("📋 Table Structure:", result.rows);
    } catch (e) {
        console.error("Check Failed:", e.message);
    }
    process.exit(0);
};

check();
