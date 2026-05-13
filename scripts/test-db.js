// ======================================================
// 🧪 TITAN INTEGRATION TEST SUITE (v2.3 - PASSWORD FIXED)
// ======================================================
// Usage: node scripts/test-db.js
// ======================================================

import TitanDB, { SystemDiagnostics } from "../services/hybridDB.js"; 

// --- 🔧 TEST CONFIGURATION ---
const TEST_CONFIG = {
    BATCH_SIZE: 10,       // Number of concurrent users to create
    SYNC_TIMEOUT: 60000,  // Max wait time for sync (60s)
    POLL_INTERVAL: 2000,  // Check status every 2s
};

// --- 🛠️ HELPERS ---
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const getRandomUser = (idx) => ({
    name: `StressUser_${idx}_${Date.now()}`,
    email: `stress_${idx}_${Date.now()}@titan.test`,
    phone: `017${String(Date.now()).slice(-8)}`,
    password: "TestPassword123!" // ✅ FIXED: Password Added (Required by v3000)
});

// --- 🚀 MAIN TEST RUNNER ---
const runStressTest = async () => {
    console.log("\n🔥 [TITAN TEST] Starting Enterprise Stress Test...");
    console.log(`   Target: Create ${TEST_CONFIG.BATCH_SIZE} Users Concurrently`);

    const testData = Array.from({ length: TEST_CONFIG.BATCH_SIZE }, (_, i) => getRandomUser(i));
    let successCount = 0;

    try {
        // 1. Initialize Engine
        console.log("🔹 Initializing TitanDB Engine...");
        await TitanDB.init();
        await sleep(2000); // Allow pool initialization

        // 2. CONCURRENCY TEST (Parallel Writes)
        console.log("\n🚀 [STEP 1] Firing Concurrent Write Requests...");
        const start = Date.now();
        
        const results = await Promise.all(testData.map(u => TitanDB.createUser(u)));
        
        const duration = Date.now() - start;
        const successes = results.filter(r => r.success);
        const failures = results.filter(r => !r.success);

        successCount = successes.length;

        console.log(`   ✅ Success: ${successCount}`);
        console.log(`   ❌ Failed:  ${failures.length}`);
        console.log(`   ⏱️ Time:    ${duration}ms`);

        if (failures.length > 0) {
            console.error("   ⚠️ Write Failures Detected:", failures[0]);
            // Don't exit yet, check if others sync
        }

        // 3. IDEMPOTENCY TEST (Duplicate Write)
        console.log("\n🔄 [STEP 2] Testing Duplicate Handling...");
        
        // Try creating the first user again
        const duplicateResult = await TitanDB.createUser(testData[0]);
        
        if (!duplicateResult.success && duplicateResult.status === 409) {
            console.log("   ✅ System correctly blocked duplicate user.");
        } else {
            console.error("   ❌ FAILED: System allowed duplicate or crashed!", duplicateResult);
            process.exit(1);
        }

        // 4. SMART POLLING FOR SYNC (Wait for Worker)
        console.log("\n⏳ [STEP 3] Waiting for Worker Sync...");
        let synced = false;
        let attempts = 0;
        const maxAttempts = TEST_CONFIG.SYNC_TIMEOUT / TEST_CONFIG.POLL_INTERVAL;

        while (attempts < maxAttempts) {
            const health = await SystemDiagnostics.getHealth();
            const q = health.queue;
            
            // Log status line
            process.stdout.write(`   Attempt ${attempts + 1}: Pending=${q.pending}, Processing=${q.processing}, Completed=${q.completed}, Dead=${q.dead} [Mode: ${health.oracleMode}] \r`);

            // Check Success Condition
            // Note: We check if completed count increased by at least our success count
            if (q.pending === 0 && q.processing === 0 && q.dead === 0 && q.completed >= successCount) {
                synced = true;
                console.log("\n\n   ✅ Sync Queue Cleared!");
                break;
            }
            
            if (q.dead > 0) {
                console.error("\n\n   ❌ CRITICAL: Jobs moved to Dead Letter Queue!");
                process.exit(1);
            }

            await sleep(TEST_CONFIG.POLL_INTERVAL);
            attempts++;
        }

        if (!synced) {
            console.error("\n   ❌ TIMEOUT: Sync took too long.");
            process.exit(1);
        }

        console.log("\n🎉 [RESULT] TEST PASSED: Mongo Write + Queue Sync Successful!");

    } catch (error) {
        console.error("\n💥 [FATAL] Test Suite Crashed:", error);
        process.exit(1);
    } finally {
        console.log("\n🏁 Test Complete. Exiting...");
        process.exit(0);
    }
};

runStressTest();
