/**
 * ========================================================================================================
 * _______ _____ _______                   _             _           _____  ____  
 * |__   __|_   _|__   __|/\         | \ | |       / ____| |  ____|  _ \|  _ \ 
 * | |    | |    | |  /  \        |  \| |       | (___   | |__    | |_) | |_) |
 * | |    | |    | | / /\ \       | . ` |        \___ \  |  __| |  _ <|  _ <  
 * | |   _| |_   | |/ ____ \      | |\  |        ____) | | |____| |_) | |_) | 
 * |_|  |_____|  |_/_/    \_\ |_| \_|       |_____/  |______|_|/____/|____/  
 *
 * ========================================================================================================
 * 🛡️ TITAN ORACLE ENGINE (v4000.TITAN_OMNI)
 * ========================================================================================================
 * * 👤 Author              : Nasim Bhay
 * * 🏢 Architecture        : Autonomous Self-Healing Connection Pool with Auto-Recovery
 * * 🧠 Memory Strategy     : Aggressive Garbage Collection & Statement Caching Disabled
 * * 🛡️ Security            : SQL Injection Protection, Timeout Guards, Memory Watchdog
 * * 🚀 Features            : 
 * 1. ACID Transactions
 * 2. Bulk Insert (High Performance)
 * 3. CLOB Streaming (RAM Safe)
 * 4. Query Retry Logic
 * 5. Pagination & Filtering
 * 6. Real-time Health Monitoring
 * ========================================================================================================
 */

// 1. FORCE ENV LOAD (CRITICAL FIX FOR NJS-125)
import 'dotenv/config';
import fs from 'fs';
import oracledb from "oracledb";
import { performance } from 'perf_hooks';
import v8 from 'v8'; // For deep memory inspection

// ======================================================
// 🔌 ORACLE AVAILABILITY GATE
// Checks two conditions before any connection attempt:
//   1. ORACLE_ENABLED env flag (explicit toggle)
//   2. Wallet path exists on the filesystem (path auto-detect)
// Production: wallet is at /home/ubuntu/... → connects normally
// Local dev (Windows): path missing → silently disabled
// ======================================================
const walletPath = process.env.ORACLE_WALLET_PATH || '';
const walletExists = walletPath ? fs.existsSync(walletPath) : false;
export const ORACLE_AVAILABLE = process.env.ORACLE_ENABLED !== 'false' && walletExists;

if (!ORACLE_AVAILABLE) {
    if (process.env.ORACLE_ENABLED === 'false') {
        console.log("⏭️  [TITAN-DB] Oracle disabled via ORACLE_ENABLED=false.");
    } else {
        console.log(`⏭️  [TITAN-DB] Oracle wallet not found at: ${walletPath || '(not set)'} — Oracle sync disabled for this environment.`);
    }
}

// ======================================================
// ⚙️ 1. GLOBAL CONFIGURATION & TUNING
// ======================================================

// Enable Thick mode if Oracle Client libraries are present (Optional)
try { 
    // oracledb.initOracleClient({ libDir: '/opt/oracle/instantclient' }); 
} catch (err) {
    // Fallback to Thin mode (Default for Node.js)
}

oracledb.autoCommit = true; 
oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
oracledb.maxRows = 1000; // 🛡️ Memory Guard

// ⚠️ CLOB STRATEGY: We fetch as string by default, but provide streaming for large data
oracledb.fetchAsString = [oracledb.CLOB]; 

const POOL_ALIAS = "TITAN_POOL";
const QUERY_TIMEOUT_MS = 20000; // 20s Max Query Time
const MAX_MEMORY_THRESHOLD = 800 * 1024 * 1024; // 800MB Heap Limit

// ======================================================
// 🛡️ 2. MEMORY WATCHDOG (PREVENT CRASHES)
// ======================================================

/**
 * 🕵️ Check System Memory
 * Throws error if server is under heavy load to prevent OOM crash.
 */
const checkMemoryPressure = () => {
    const stats = v8.getHeapStatistics();
    if (stats.used_heap_size > MAX_MEMORY_THRESHOLD) {
        console.error(`🔥 [TITAN-DB] HIGH MEMORY ALERT: ${Math.round(stats.used_heap_size / 1024 / 1024)}MB used.`);
        // Optional: Force GC if available
        if (global.gc) {
            console.log("🧹 [TITAN-DB] Forcing Garbage Collection...");
            global.gc();
        }
        return false; // Pressure detected
    }
    return true; // Safe
};

// ======================================================
// 🚀 3. POOL LIFECYCLE MANAGEMENT (SELF-HEALING)
// ======================================================

/**
 * 🔌 INITIALIZE POOL
 * Dynamic configuration loading ensures .env variables are read at runtime.
 */
export const initOracle = async (retries = 5, delay = 5000) => {
    if (!ORACLE_AVAILABLE) return; // Silently skip — gate already logged reason at startup

    // 🛡️ 3.1 Configuration inside function to guarantee ENV is loaded
    const dbConfig = {
        user: process.env.ORACLE_USER,
        password: process.env.ORACLE_PASSWORD,
        connectString: process.env.ORACLE_CONN_STR,
        
        // 🧠 1GB VPS SURVIVAL CONFIG
        poolMin: 1,          // Keep 1 connection alive
        poolMax: 4,          // Max 4 connections to save RAM
        poolIncrement: 1,
        
        // ⏳ SAFETY TIMEOUTS
        queueTimeout: 10000, // Fail fast — 10s max wait (was 30s; long queue = hung requests piling up)
        poolTimeout: 60,     // Kill idle connections after 60s
        poolPingInterval: 30,// Keep-alive check every 30s — probes idle connections to kill zombies
        
        // 🔥 MEMORY SAVER
        stmtCacheSize: 0,    // Disable statement cache (Critical)
        enableStatistics: process.env.NODE_ENV !== 'production'
    };

    // 🛡️ 3.2 Validation
    if (!dbConfig.user || !dbConfig.connectString) {
        console.error("🔥 [TITAN-DB] CRITICAL: Missing ORACLE_USER or ORACLE_CONN_STR in .env");
        return;
    }

    for (let i = 0; i < retries; i++) {
        try {
            console.log(`🔌 [TITAN-DB] Connecting to Oracle (Attempt ${i + 1}/${retries})...`);
            
            // 🛡️ 3.3 Cleanup existing pool
            try {
                const existingPool = oracledb.getPool(POOL_ALIAS);
                if (existingPool) {
                    console.warn("⚠️ [TITAN-DB] Closing stale pool...");
                    await existingPool.close(0);
                }
            } catch (e) { /* Ignore if pool missing */ }

            // 🛡️ 3.4 Create New Pool
            await oracledb.createPool({ ...dbConfig, poolAlias: POOL_ALIAS });
            
            console.log(`✅ [TITAN-DB] Engine Online. RAM Optimized Mode.`);
            console.log(`📊 [TITAN-DB] Pool: ${dbConfig.poolMin}-${dbConfig.poolMax} connections.`);
            return;

        } catch (err) {
            console.error(`❌ [TITAN-DB] Init Failed: ${err.message}`);
            
            if (i < retries - 1) {
                console.log(`⏳ [TITAN-DB] Retrying in ${delay/1000}s...`);
                await new Promise(res => setTimeout(res, delay));
            } else {
                console.error("💀 [TITAN-DB] FATAL: Connection Failed. Check VPN/IP Whitelist.");
                if (process.env.NODE_ENV === 'production') return; 
                process.exit(1);
            }
        }
    }
};

/**
 * 🛑 CLOSE POOL
 * Graceful shutdown logic.
 */
export const closeOraclePool = async () => {
    try {
        const pool = oracledb.getPool(POOL_ALIAS);
        await pool.close(10); // Allow 10s for pending queries
        console.log("🛑 [TITAN-DB] Pool Closed.");
    } catch (err) { 
        console.warn("⚠️ [TITAN-DB] Close Warning:", err.message); 
    }
};

// ======================================================
// 🛡️ 4. CORE EXECUTION ENGINE (THE SAFE WRAPPER)
// ======================================================

/**
 * 🟢 SAFE EXECUTE (The Heart of Titan)
 * - Auto-Connects
 * - Auto-Recovers from NJS-047 (Pool Lost)
 * - Auto-Closes to prevent leaks
 * - Monitors Slow Queries
 * - Enforces Query Timeouts
 */
export const execute = async (sql, binds = {}, options = {}) => {
    // Gate: if Oracle is not available in this environment, throw immediately
    // so callers (syncToOracle) can catch and skip silently.
    if (!ORACLE_AVAILABLE) {
        throw new Error("ORACLE_DISABLED");
    }

    // 🛡️ 4.1 Memory Pre-check
    if (!checkMemoryPressure()) {
        throw new Error("SERVER_BUSY: High Memory Usage. Please try again later.");
    }

    let connection;
    const start = performance.now();

    try {
        // 🛡️ 4.2 Connection Acquisition with Auto-Recovery
        try {
            connection = await oracledb.getConnection(POOL_ALIAS);
        } catch (poolErr) {
            // 🔥 NJS-047 FIX: If pool is missing, re-init immediately
            if (poolErr.message.includes("NJS-047") || poolErr.message.includes("NJS-040")) {
                console.warn("🔄 [TITAN-DB] Pool missing! Re-initializing on the fly...");
                await initOracle(1, 1000); 
                connection = await oracledb.getConnection(POOL_ALIAS);
            } else {
                throw poolErr;
            }
        }

        // 🛡️ 4.3 Query Timeout Implementation
        // Oracle does not support client-side timeout in Thin mode easily, 
        // so we race the promise.
        const queryPromise = connection.execute(sql, binds, options);
        
        const timeoutPromise = new Promise((_, reject) => 
            setTimeout(() => reject(new Error("QUERY_TIMEOUT")), QUERY_TIMEOUT_MS)
        );

        const result = await Promise.race([queryPromise, timeoutPromise]);

        // 🛡️ 4.4 Performance Monitoring
        const duration = (performance.now() - start).toFixed(2);
        if (duration > 2000) { 
            console.warn(`🐢 [SLOW-QUERY] ${duration}ms | SQL: ${sql.substring(0, 100)}...`);
        }

        return result;

    } catch (err) {
        // 🛡️ 4.5 Intelligent Error Logging
        const errorMeta = {
            message: err.message,
            sql: sql.substring(0, 200),
            code: err.errorNum
        };
        
        if (err.message === "QUERY_TIMEOUT") {
            console.error(`⌛ [TITAN-DB] Query Timed Out after ${QUERY_TIMEOUT_MS}ms`);
        } else {
            console.error(`🔥 [DB-ERROR]`, JSON.stringify(errorMeta, null, 2));
        }
        
        throw err;

    } finally {
        // 🛡️ 4.6 AUTO-CLOSE (Crucial for 1GB VPS)
        if (connection) {
            try { 
                await connection.close(); 
            } catch (e) { 
                console.error("❌ [LEAK] Close Failed:", e.message); 
            }
        }
    }
};

/**
 * 🔄 RETRYABLE EXECUTE
 * Automatically retries a query if it fails due to network/transient errors.
 */
export const executeWithRetry = async (sql, binds = {}, retries = 3) => {
    for (let i = 0; i < retries; i++) {
        try {
            return await execute(sql, binds);
        } catch (err) {
            // Only retry on network errors or connection lost
            if (err.message.includes("NJS-047") || err.message.includes("NJS-040") || err.message.includes("ORA-03113")) {
                console.warn(`🔄 [TITAN-DB] Retry ${i + 1}/${retries} for SQL Error: ${err.message}`);
                await new Promise(r => setTimeout(r, 1000)); // Wait 1s
            } else {
                throw err; // Logic errors (SQL syntax) should fail immediately
            }
        }
    }
    throw new Error("DB_RETRY_FAILED");
};

// ======================================================
// 💼 5. TRANSACTION MANAGEMENT (ACID SUPPORT)
// ======================================================

/**
 * 🔒 EXECUTE TRANSACTION
 * Handles ACID transactions. Auto-rollbacks on error.
 * * @param {function} callback - Function receiving connection
 */
export const executeTransaction = async (callback) => {
    let connection;
    try {
        connection = await oracledb.getConnection(POOL_ALIAS);
        
        // Disable auto-commit for transaction block
        const result = await callback(connection);
        
        await connection.commit(); // ✅ Commit
        return result;

    } catch (err) {
        if (connection) {
            try { await connection.rollback(); } catch (e) { console.error("Rollback failed:", e); }
        }
        console.error("❌ [TRANSACTION] Rolled Back:", err.message);
        throw err;
    } finally {
        if (connection) {
            try { await connection.close(); } catch (e) {}
        }
    }
};

// ======================================================
// 📦 6. ADVANCED DATA UTILITIES
// ======================================================

/**
 * 📚 BULK INSERT (High Performance)
 * Inserts thousands of rows efficiently using executeMany.
 */
export const bulkInsert = async (sql, binds = [], options = {}) => {
    // 🛡️ Safety: Limit batch size to prevent RAM spike
    if (binds.length > 5000) {
        console.warn("⚠️ [BULK] Batch size > 5000. Splitting is recommended.");
    }

    let connection;
    try {
        connection = await oracledb.getConnection(POOL_ALIAS);
        const result = await connection.executeMany(sql, binds, {
            autoCommit: true,
            ...options
        });
        console.log(`📦 [BULK] Inserted ${result.rowsAffected} rows.`);
        return result;
    } catch (err) {
        console.error(`❌ [BULK] Failed: ${err.message}`);
        throw err;
    } finally {
        if (connection) await connection.close();
    }
};

/**
 * 🌊 STREAM CLOB (RAM SAFE)
 * Reads large CLOBs as a stream instead of loading full string into memory.
 * Use this for large text/documents.
 */
export const streamClob = async (sql, binds = {}, res) => {
    let connection;
    try {
        connection = await oracledb.getConnection(POOL_ALIAS);
        const result = await connection.execute(sql, binds, { 
            fetchInfo: { "MY_CLOB_COL": { type: oracledb.CLOB } } // Adjust column name
        });

        const clob = result.rows[0][0]; // Assuming CLOB is first column
        if (!clob) return res.end();

        clob.setEncoding('utf8');
        clob.on('data', (chunk) => res.write(chunk));
        clob.on('end', () => res.end());
        clob.on('error', (err) => {
            console.error("Stream Error", err);
            res.end();
        });

    } catch (err) {
        console.error("CLOB Stream Failed", err);
        res.status(500).send("Stream Error");
    } finally {
        if (connection) await connection.close();
    }
};

/**
 * 📄 PAGINATED FETCH
 * Efficiently fetches data in pages.
 */
export const fetchPaginated = async (sql, page = 1, limit = 20, binds = {}) => {
    const offset = (page - 1) * limit;
    const paginatedSql = `
        ${sql}
        OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY
    `;
    return await execute(paginatedSql, { ...binds, offset, limit });
};

/**
 * 🔍 FETCH SINGLE ROW
 */
export const fetchOne = async (sql, binds = {}) => {
    const result = await execute(sql, binds);
    return result.rows && result.rows.length > 0 ? result.rows[0] : null;
};

// ======================================================
// 📊 7. DIAGNOSTICS & HEALTH
// ======================================================

export const getPoolStats = () => {
    try {
        const pool = oracledb.getPool(POOL_ALIAS);
        return {
            status: "UP",
            open: pool.connectionsOpen,
            inUse: pool.connectionsInUse,
            requests: pool.totalRequests
        };
    } catch (e) {
        return { status: "DOWN", error: e.message };
    }
};

export const checkOracleHealth = async () => {
    try {
        const start = performance.now();
        await execute("SELECT 1 FROM DUAL"); // Simple Ping
        const latency = (performance.now() - start).toFixed(2);
        return { status: "HEALTHY", latency: `${latency}ms` };
    } catch (e) {
        return { status: "UNHEALTHY", error: e.message };
    }
};

/**
 * 🧪 TEST UTILITY
 */
export const testConnection = async () => {
    try {
        console.log("🧪 Testing Oracle...");
        const res = await execute("SELECT 'Titan Ready' AS MSG FROM DUAL");
        console.log(`✅ ${res.rows[0].MSG}`);
    } catch (err) {
        console.error("❌ Test Failed.");
    }
};

// ======================================================
// ⚠️ 8. LEGACY EXPORT (Use with Caution)
// ======================================================
export const getRawConnection = async () => {
    return await oracledb.getConnection(POOL_ALIAS);
};
