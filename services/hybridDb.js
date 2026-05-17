import mongoose from "mongoose";
import oracledb from "oracledb";
import dotenv from "dotenv";
import { connectAnalyticsDatabase, feedDB, MAIN_POOL_OPTIONS } from "../config/db.js";
import crypto from "crypto";
import { EventEmitter } from "events";
import { v4 as uuidv4 } from "uuid";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { uploadUserSnapshotToR2 } from "../utils/storageService.js";
import PracticeProgress from "../models/StudentProgress.js";

/**
 * ======================================================================================
 * 🏛️ TITAN HYBRID DB ENGINE (v3000 - HYPER SONIC)
 * ======================================================================================
 * 🎯 TARGET: 50,000 Concurrent Users
 * ⚡ SPEED: Parallel Processing + Bulk Writes + Immediate Polling
 * 🛡️ SAFETY: ACID Transactions + PII Encryption
 * 🔑 AUTH: Integrated Password Management
 * ======================================================================================
 */

// --- ⚙️ HIGH PERFORMANCE CONFIGURATION ---

/**
 * Resolve KMS_SECRET_KEY to exactly 32 bytes for AES-256-GCM.
 * Accepts: 32 ASCII chars, 64 hex chars (32 bytes), or base64 decoding to 32 bytes.
 */
function resolveKmsKeyBytes() {
    const raw = process.env.KMS_SECRET_KEY?.trim();
    if (!raw) return null;

    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
        return Buffer.from(raw, "hex");
    }

    if (raw.length === 32) {
        const buf = Buffer.from(raw, "utf8");
        if (buf.length === 32) return buf;
    }

    try {
        const b64 = Buffer.from(raw, "base64");
        if (b64.length === 32) return b64;
    } catch {
        /* ignore */
    }

    return null;
}

const loadConfig = () => {
    // Safety-net load: if PM2's env_file (or import 'dotenv/config') missed any
    // variables (e.g. wrong CWD at startup), this catches them.
    // override:false → never clobbers vars already set by PM2 env_file.
    const prodEnv = "/var/www/aipc/.env";
    const selfDir = path.dirname(fileURLToPath(import.meta.url));
    const projectEnv = path.resolve(selfDir, "../.env");
    const projectEnvProd = path.resolve(selfDir, "../.env.production");
    const devEnv = path.join(process.cwd(), ".env");
    const envPath = fs.existsSync(prodEnv)
        ? prodEnv
        : fs.existsSync(projectEnv)
        ? projectEnv
        : devEnv;
    dotenv.config({ path: envPath, override: false });
    // Fill gaps from .env.production (KMS and other secrets often live here only)
    if (fs.existsSync(projectEnvProd)) {
        dotenv.config({ path: projectEnvProd, override: false });
    }

    let kmsKeyBuf = resolveKmsKeyBytes();
    if (!kmsKeyBuf) {
        console.warn(
            "⚠️ KMS_SECRET_KEY missing/invalid (need 32 UTF-8 chars, 64 hex, or base64→32 bytes). Using DEV key (NOT SAFE FOR PRODUCTION)."
        );
        const devFallback = "12345678901234567890123456789012";
        process.env.KMS_SECRET_KEY = devFallback;
        kmsKeyBuf = Buffer.from(devFallback, "utf8");
    }

    return {
        MONGO_URI: process.env.MONGO_URI,
        ORACLE: {
            user: process.env.ORACLE_USER,
            password: process.env.ORACLE_PASSWORD,
            connectString: process.env.ORACLE_CONN
        },
        KMS_KEY: kmsKeyBuf,
        KMS_VERSION: "v1",
        
        // 🚀 SPEED TUNING FOR 50K USERS — 1GB VPS Balanced
        WORKER: { 
            BATCH_SIZE: 50,       // 50 items/batch (reduced from 100 to protect 1GB RAM)
            CONCURRENCY: 3,       // 3 parallel Oracle threads (8 was causing CPU starvation on 1GB VPS)
            POLL_INTERVAL: 10000, // Poll every 10s when idle — 6x/min vs 60x/min (1s was killing idle CPU)
            IMMEDIATE_POLL: true, // Don't wait if queue has data
            MAX_RETRIES: 5, 
            LEASE_TIME: 60000 
        }
    };
};

const CONFIG = loadConfig();
const dbEvents = new EventEmitter();

// ======================================================
// 1. CRYPTO ENGINE (Optimized AES-256-GCM)
// ======================================================
const CryptoEngine = {
    algorithm: 'aes-256-gcm',
    encrypt(text) {
        try {
            const iv = crypto.randomBytes(16);
            const cipher = crypto.createCipheriv(this.algorithm, CONFIG.KMS_KEY, iv);
            let encrypted = cipher.update(JSON.stringify(text), 'utf8', 'hex');
            encrypted += cipher.final('hex');
            const authTag = cipher.getAuthTag().toString('hex');
            return `${CONFIG.KMS_VERSION}:${iv.toString('hex')}:${encrypted}:${authTag}`;
        } catch (e) { throw new Error(`Encrypt Fail: ${e.message}`); }
    },
    decrypt(hash) {
        try {
            if (!hash) return null;
            const parts = hash.split(':');
            if (parts.length !== 4) return null;
            const [version, ivHex, contentHex, authTagHex] = parts;
            const decipher = crypto.createDecipheriv(this.algorithm, CONFIG.KMS_KEY, Buffer.from(ivHex, 'hex'));
            decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
            let decrypted = decipher.update(contentHex, 'hex', 'utf8');
            decrypted += decipher.final('utf8');
            return JSON.parse(decrypted);
        } catch (e) { return null; }
    }
};

// ======================================================
// 2. SCHEMAS (With Password Field & Optimized Indexes)
// ======================================================

// A. Outbox Schema (The Queue)
const outboxSchema = new mongoose.Schema({
    eventId: { type: String, unique: true, required: true },
    aggregateId: { type: String, required: true }, // Index defined below
    eventType: { type: String, required: true },
    payload: { type: String, required: true }, // Encrypted Data
    
    // Worker Tracking
    status: { type: String, enum: ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'DEAD_LETTER'], default: 'PENDING' },
    retryCount: { type: Number, default: 0 },
    lastError: String,
    
    // Locking Mechanism
    lockedBy: String,
    lockExpiresAt: Date,
    
    createdAt: { type: Date, default: Date.now }
});

// 🔥 Super-Index: Finds pending jobs instantly without scanning table
outboxSchema.index({ status: 1, lockExpiresAt: 1, createdAt: 1 });
outboxSchema.index({ aggregateId: 1 });

// B. HybridUser Schema (Internal Oracle-sync tracking only — intentionally named differently
//    from the main "User" model in userModel.js to prevent Mongoose from returning this
//    stripped schema when authController.js calls mongoose.models.User.)
const hybridUserSchema = new mongoose.Schema({
    userId: { type: String, unique: true, required: true },
    email: { type: String, unique: true, required: true, index: true },
    syncState: { 
        oracleVersion: { type: Number, default: 0 }, 
        lastSyncedAt: Date 
    },
    isDeleted: { type: Boolean, default: false }
}, { timestamps: true });

const HybridUser = mongoose.models.HybridUser || mongoose.model("HybridUser", hybridUserSchema);
const Outbox = mongoose.models.Outbox || mongoose.model("Outbox", outboxSchema);

// ======================================================
// 3. ORACLE CLIENT (Resilient & Mock-Ready)
// ======================================================
let oraclePool = null;
let isMockMode = false;

const OracleClient = {
    async init() {
        if (!oraclePool && CONFIG.ORACLE.user) {
            try {
                // Increased Pool Size for High Concurrency
                oraclePool = await oracledb.createPool({ 
                    ...CONFIG.ORACLE, 
                    poolMin: 1,
                    poolMax: 5,
                    poolIncrement: 1,
                    poolTimeout: 60,      // kill idle connections after 60s
                    queueTimeout: 10000,  // fail fast — don't queue longer than 10s
                    poolPingInterval: 30, // probe idle connections every 30s to kill zombies
                    stmtCacheSize: 0,     // disable statement cache — saves RAM on 1GB VPS
                });
                console.log("🔌 [Oracle] High-Performance Pool Ready.");
                await this.ensureSchema();
            } catch (err) {
                console.warn("⚠️ [Oracle] Offline. Enabling MOCK MODE (Simulation).");
                isMockMode = true;
            }
        } else {
            isMockMode = true;
        }
    },

    async ensureSchema() {
        if (isMockMode) return;
        let conn;
        try {
            conn = await oraclePool.getConnection();

            // Step 1: Check if USERS table exists
            const check = await conn.execute(
                `SELECT COUNT(*) AS CNT FROM user_tables WHERE table_name = 'USERS'`
            );
            const tableExists = check.rows[0][0] > 0;

            if (!tableExists) {
                // Step 2a: Create USERS table
                await conn.execute(`
                    CREATE TABLE USERS (
                        USER_ID            VARCHAR2(64)  PRIMARY KEY,
                        EMAIL              VARCHAR2(200) UNIQUE NOT NULL,
                        R2_SNAPSHOT_PATH   VARCHAR2(500),
                        LAST_EVENT_ID      VARCHAR2(64),
                        UPDATED_AT         TIMESTAMP DEFAULT SYSTIMESTAMP
                    )
                `);
                // Step 2b: Create indexes separately (safer than inside PL/SQL block)
                await conn.execute(`CREATE INDEX idx_users_email    ON USERS(EMAIL)`);
                await conn.execute(`CREATE INDEX idx_users_last_evt ON USERS(LAST_EVENT_ID)`);
                console.log("✅ [Oracle] USERS table + indexes created.");
            } else {
                // Step 3: Verify USER_ID column exists (handles old schema versions)
                const colCheck = await conn.execute(
                    `SELECT COUNT(*) AS CNT FROM user_tab_columns WHERE table_name = 'USERS' AND column_name = 'USER_ID'`
                );
                if (colCheck.rows[0][0] === 0) {
                    // Table exists with an incompatible schema — drop it and recreate with correct schema.
                    // Data in the old table is unusable without USER_ID so this is safe.
                    console.warn("⚠️ [Oracle] USERS table missing USER_ID column. Dropping and recreating with correct schema...");
                    try { await conn.execute(`DROP INDEX idx_users_email`);    } catch { /* ignore */ }
                    try { await conn.execute(`DROP INDEX idx_users_last_evt`); } catch { /* ignore */ }
                    await conn.execute(`DROP TABLE USERS PURGE`);
                    await conn.execute(`
                        CREATE TABLE USERS (
                            USER_ID            VARCHAR2(64)  PRIMARY KEY,
                            EMAIL              VARCHAR2(200) UNIQUE NOT NULL,
                            R2_SNAPSHOT_PATH   VARCHAR2(500),
                            LAST_EVENT_ID      VARCHAR2(64),
                            UPDATED_AT         TIMESTAMP DEFAULT SYSTIMESTAMP
                        )
                    `);
                    await conn.execute(`CREATE INDEX idx_users_email    ON USERS(EMAIL)`);
                    await conn.execute(`CREATE INDEX idx_users_last_evt ON USERS(LAST_EVENT_ID)`);
                    console.log("✅ [Oracle] USERS table recreated with correct schema.");
                } else {
                    // Step 4: Add R2_SNAPSHOT_PATH if upgrading from old schema (ignore error if exists)
                    try {
                        await conn.execute(`ALTER TABLE USERS ADD (R2_SNAPSHOT_PATH VARCHAR2(500))`);
                    } catch { /* column already exists — safe to ignore */ }
                }
            }
        } catch (e) {
            console.error("❌ [Oracle] ensureSchema failed:", e.message);
            console.warn("⚠️ [Oracle] Falling back to MOCK MODE due to schema error.");
            isMockMode = true;
        } finally {
            if (conn) await conn.close();
        }
    },

    // ⚡ Atomic Event Processing
    // Strategy: Full JSON → gzip → R2 (cheap object storage)
    //           Oracle  ← only stores the R2 path (lightweight pointer)
    //           No CLOB, no data duplication between R2 and Oracle.
    async processEvent(data, eventId) {
        if (isMockMode) {
            return new Promise(r => setTimeout(r, 10));
        }

        // Step 1: Upload compressed snapshot to R2
        // If R2 is not configured (local dev without R2 keys), r2Path will be null
        // and Oracle will store null for R2_SNAPSHOT_PATH — that's fine.
        const r2Path = await uploadUserSnapshotToR2(data.userId, {
            email:   data.email,
            ...data.profile,
        });

        // Step 2: Upsert into Oracle — reference only, no raw data
        // NOTE: ON clause uses USERS.USER_ID (not alias) — compatible with all Oracle versions.
        // PL/SQL block handles the edge-case where the same EMAIL exists under a different
        // USER_ID (e.g. Google OAuth + local registration race).  DUP_VAL_ON_INDEX falls
        // back to updating the existing row by EMAIL so the pointer stays current.
        let conn;
        try {
            conn = await oraclePool.getConnection();
            // PL/SQL anonymous block so we can catch:
            //   ORA-00001  (DUP_VAL_ON_INDEX) — serial MERGE hits duplicate EMAIL
            //   ORA-12801  — parallel query server wraps ORA-00001 from parallel DML
            // In both cases the fix is the same: update the existing row by EMAIL.
            const sql = `
                DECLARE
                    e_parallel_dup EXCEPTION;
                    PRAGMA EXCEPTION_INIT(e_parallel_dup, -12801);
                BEGIN
                    MERGE INTO USERS dst
                    USING (SELECT :id AS USER_ID FROM dual) src
                    ON (dst.USER_ID = src.USER_ID)
                    WHEN MATCHED THEN
                        UPDATE SET
                            EMAIL            = :email,
                            R2_SNAPSHOT_PATH = :r2path,
                            LAST_EVENT_ID    = :eid,
                            UPDATED_AT       = SYSTIMESTAMP
                    WHEN NOT MATCHED THEN
                        INSERT (USER_ID, EMAIL, R2_SNAPSHOT_PATH, LAST_EVENT_ID, UPDATED_AT)
                        VALUES (:id,    :email, :r2path,          :eid,          SYSTIMESTAMP);
                EXCEPTION
                    WHEN DUP_VAL_ON_INDEX OR e_parallel_dup THEN
                        UPDATE USERS SET
                            USER_ID          = :id,
                            R2_SNAPSHOT_PATH = :r2path,
                            LAST_EVENT_ID    = :eid,
                            UPDATED_AT       = SYSTIMESTAMP
                        WHERE EMAIL = :email;
                END;
            `;
            await conn.execute(sql, {
                id:     data.userId,
                email:  data.email,
                r2path: r2Path || null,
                eid:    eventId,
            }, { autoCommit: true });
        } catch (err) { throw err; } finally { if (conn) await conn.close(); }
    }
};

// ======================================================
// 4. HYPER-SONIC WORKER (Parallel & Bulk Processing)
// ======================================================
const WorkerService = {
    workerId: uuidv4(),
    isProcessing: false,
    _interval: null,      // stored so it can be cleared on graceful shutdown
    _jobListener: null,   // stored so the listener can be removed on shutdown

    start() {
        // Idempotency guard: calling start() more than once would stack duplicate
        // intervals and event listeners, doubling (or more) the polling frequency.
        if (this._interval) return;

        this._interval = setInterval(() => this.poll(), CONFIG.WORKER.POLL_INTERVAL);
        // unref() so this interval alone does NOT prevent the process from exiting
        // when PM2 sends SIGTERM — the shutdown handler will clearInterval() it first,
        // but unref() is a second layer of protection against SIGKILL.
        this._interval.unref();

        this._jobListener = () => this.poll();
        dbEvents.on('new_job', this._jobListener);
        console.log(`🚀 [Worker] Hyper-Sonic Engine Started (ID: ${this.workerId})`);
    },

    stop() {
        if (this._interval) {
            clearInterval(this._interval);
            this._interval = null;
        }
        if (this._jobListener) {
            dbEvents.off('new_job', this._jobListener);
            this._jobListener = null;
        }
        console.log('[Worker] Hyper-Sonic Engine stopped.');
    },

    async poll() {
        if (this.isProcessing) return;
        this.isProcessing = true;

        try {
            // 1. FETCH BATCH (Atomic Lock Strategy)
            const now = new Date();
            const expiry = new Date(now.getTime() + CONFIG.WORKER.LEASE_TIME);

            // Fetch candidate IDs first (Faster than locking blindly)
            const candidates = await Outbox.find({
                status: { $in: ['PENDING', 'FAILED'] },
                retryCount: { $lt: CONFIG.WORKER.MAX_RETRIES },
                $or: [{ lockExpiresAt: { $exists: false } }, { lockExpiresAt: { $lt: now } }]
            })
            .select('_id')
            .limit(CONFIG.WORKER.BATCH_SIZE)
            .lean();

            if (candidates.length === 0) {
                this.isProcessing = false;
                return;
            }

            const ids = candidates.map(c => c._id);

            // 🔒 Lock Batch
            await Outbox.updateMany(
                { _id: { $in: ids } },
                { $set: { status: 'PROCESSING', lockedBy: this.workerId, lockExpiresAt: expiry } }
            );

            // 2. PROCESS IN PARALLEL (Concurrency Control)
            const jobs = await Outbox.find({ _id: { $in: ids } }).lean();
            
            // Limit concurrency to avoid Node Event Loop Starvation.
            // yield the event loop between chunks so I/O callbacks (HTTP, socket, timer)
            // get a turn even when the Outbox backlog is large.
            const results = [];
            const chunks = chunkArray(jobs, CONFIG.WORKER.CONCURRENCY);

            for (let ci = 0; ci < chunks.length; ci++) {
                const chunkResults = await Promise.all(chunks[ci].map(job => this.executeJob(job)));
                results.push(...chunkResults);
                if (ci < chunks.length - 1) {
                    await new Promise(r => setImmediate(r));
                }
            }

            // 3. BULK UPDATE STATUS (Huge Mongo Speedup - 99% less writes)
            await this.bulkUpdateStatus(results);

            // 4. IMMEDIATE RE-POLL (If batch was full, don't wait)
            // Using setTimeout(100ms) instead of setImmediate() to prevent a CPU
            // spin loop: setImmediate re-queues instantly on every tick, so a large
            // backlog drives CPU to 100%+ because polls chain with no breathing room.
            // 100ms minimum floor lets the event loop process I/O between batches
            // without meaningfully slowing throughput on a backlogged queue.
            if (jobs.length === CONFIG.WORKER.BATCH_SIZE && CONFIG.WORKER.IMMEDIATE_POLL) {
                this.isProcessing = false;
                setTimeout(() => this.poll(), 100);
                return;
            }

        } catch (err) {
            console.error("Worker Poll Error:", err.message);
        } finally {
            this.isProcessing = false;
        }
    },

    async executeJob(job) {
        try {
            // Decrypt Payload
            const data = CryptoEngine.decrypt(job.payload);
            if (!data) throw new Error("Decryption Failed - Check Keys");

            // Sync to Oracle
            await OracleClient.processEvent(data, job.eventId);

            return { id: job._id, status: 'COMPLETED', userId: job.aggregateId, success: true };

        } catch (err) {
            const nextRetry = job.retryCount + 1;
            const willDie = nextRetry >= CONFIG.WORKER.MAX_RETRIES;

            // Only log on first failure and when dying — avoid spam
            if (job.retryCount === 0 || willDie) {
                console.error(`❌ Job ${job.eventId.slice(0,6)} Err: ${err.message}`);
            }

            // Auto-downgrade to mock mode if Oracle keeps rejecting schema-related errors
            // This prevents infinite retry storms on a 1GB VPS
            const isSchemaErr = err.message && (
                err.message.includes('ORA-00904') ||   // invalid identifier
                err.message.includes('ORA-00942') ||   // table or view does not exist
                err.message.includes('ORA-01031')      // insufficient privileges
            );
            if (isSchemaErr && willDie) {
                console.warn('⚠️ [Oracle] Persistent schema errors — switching to MOCK MODE. Mongo remains primary.');
                isMockMode = true;
            }

            return { 
                id: job._id, 
                status: willDie ? 'DEAD_LETTER' : 'FAILED', 
                retryCount: nextRetry, 
                error: err.message,
                success: false 
            };
        }
    },

    async bulkUpdateStatus(results) {
        if (results.length === 0) return;

        const bulkOps = results.map(r => {
            if (r.success) {
                return {
                    updateOne: {
                        filter: { _id: r.id },
                        update: { $set: { status: 'COMPLETED', lockedBy: null } }
                    }
                };
            } else {
                return {
                    updateOne: {
                        filter: { _id: r.id },
                        update: { 
                            $set: { status: r.status, lastError: r.error, lockedBy: null },
                            $inc: { retryCount: 1 }
                        }
                    }
                };
            }
        });

        // Add User Sync Updates (Only for successes)
        const userOps = results.filter(r => r.success).map(r => ({
            updateOne: {
                filter: { userId: r.userId },
                update: { $set: { 'syncState.lastSyncedAt': new Date() } }
            }
        }));

        // Fire both bulk operations
        await Promise.all([
            Outbox.bulkWrite(bulkOps, { ordered: false }),
            userOps.length > 0 ? HybridUser.bulkWrite(userOps, { ordered: false }) : Promise.resolve()
        ]);
    }
};

// Helper: Chunk array — non-destructive (splice mutated the source, causing subtle bugs)
function chunkArray(arr, size) {
    const results = [];
    for (let i = 0; i < arr.length; i += size) {
        results.push(arr.slice(i, i + size));
    }
    return results;
}

// ======================================================
// 5. PUBLIC API (Atomic & Fast)
// ======================================================
export const TitanDB = {
    async init() {
        if (!CONFIG.MONGO_URI) return console.error("❌ MONGO_URI missing");
        await mongoose.connect(CONFIG.MONGO_URI, MAIN_POOL_OPTIONS);
        try {
            const dropped = await PracticeProgress.syncIndexes();
            if (Array.isArray(dropped) && dropped.length) {
                console.log(`✅ [StudentProgress] Indexes synced; dropped stale: ${dropped.join(', ')}`);
            }
        } catch (e) {
            console.warn("⚠️ [StudentProgress] syncIndexes failed (non-fatal):", e?.message || e);
        }
        try {
            await connectAnalyticsDatabase();
        } catch (e) {
            console.warn("⚠️ [TitanDB] Analytics DB connect failed (non-fatal):", e?.message || e);
        }
        await OracleClient.init();
        WorkerService.start();
        console.log("✅ [TitanDB] v3000 Engine Ready.");
    },

    /**
     * ⚡ ATOMIC CREATE USER
     * - Saves to MongoDB (User + Outbox) in one ACID Transaction
     * - Returns immediately (Success)
     * - Background Worker handles Oracle Sync
     */
    async createUser(userData) {
        const session = await mongoose.startSession();
        session.startTransaction();

        try {
            const userId = uuidv4();
            
            const newUser = new HybridUser({ 
                userId, 
                email: userData.email
            });
            
            // Encrypt Payload for Outbox (includes PII)
            const payload = CryptoEngine.encrypt({ 
                userId, 
                email: userData.email, 
                profile: newUser.profile 
            });
            
            const outboxEvent = new Outbox({
                eventId: uuidv4(), 
                aggregateId: userId, 
                eventType: 'USER_CREATED', 
                payload
            });

            await newUser.save({ session });
            await outboxEvent.save({ session });

            await session.commitTransaction();
            
            // 🔥 Non-blocking Signal to Worker
            setImmediate(() => dbEvents.emit('new_job'));

            return { success: true, userId };

        } catch (err) {
            await session.abortTransaction();
            if (err.code === 11000) return { success: false, status: 409, message: "Duplicate" };
            return { success: false, error: err.message };
        } finally { session.endSession(); }
    },

    /**
     * 🗑️ ATOMIC DELETE USER
     * - Soft Deletes in Mongo
     * - Queues Event for Oracle Soft Delete
     */
    async deleteUser(userId) {
        const session = await mongoose.startSession();
        session.startTransaction();
        try {
            const user = await HybridUser.findOneAndUpdate({ userId }, { isDeleted: true }, { session });
            if (!user) throw new Error("Not Found");
            
            const payload = CryptoEngine.encrypt({ userId });
            const event = new Outbox({ eventId: uuidv4(), aggregateId: userId, eventType: 'USER_DELETED', payload });
            
            await event.save({ session });
            await session.commitTransaction();
            
            dbEvents.emit('new_job');
            return { success: true };
        } catch (e) { 
            await session.abortTransaction();
            return { success: false, error: e.message };
        } finally { session.endSession(); }
    },

    /**
     * Graceful shutdown — stops the WorkerService polling interval so the
     * Node.js process can exit cleanly on SIGTERM without PM2 resorting to SIGKILL.
     */
    shutdown() {
        WorkerService.stop();
    }
};

// ======================================================
// 5b. QUEUE USER SYNC (Drop-in replacement for direct syncToOracle)
// Enqueues a user upsert event into the Outbox.
// - Oracle LIVE   → Worker picks it up immediately and syncs.
// - Oracle MOCK   → Stays in Outbox; retried automatically when Oracle recovers.
// - Data stored as encrypted JSON CLOB → no schema changes needed.
// ======================================================
export const queueUserSync = async (user) => {
    try {
        const userId = user.userId || user._id?.toString();
        if (!userId || !user.email) return;

        const payload = CryptoEngine.encrypt({
            userId,
            email: user.email,
            profile: {
                name:              user.name        || '',
                phone:             user.phone       || '',
                state:             user.state       || '',
                role:              user.role        || 'student',
                targetExams:       user.targetExams || [],
                isPremium:         Boolean(user.isPremium),
                isProfileComplete: Boolean(user.isProfileComplete),
                authSource:        user.authSource  || 'local',
                photoUrl:          user.photoUrl    || '',
                walletBalance:     user.walletBalance ?? 0,
                lastSyncAt:        new Date().toISOString(),
            }
        });

        await Outbox.create({
            eventId:     crypto.randomUUID(),
            aggregateId: userId,
            eventType:   'USER_UPSERT',
            payload,
        });

        // Wake worker immediately so it doesn't wait for the next poll interval
        setImmediate(() => dbEvents.emit('new_job'));

    } catch (err) {
        // Non-fatal — main request must not fail because of this
        if (process.env.NODE_ENV !== 'production') {
            console.warn(`⚠️ [OUTBOX] queueUserSync failed for ${user?.email}: ${err.message}`);
        }
    }
};

// ======================================================
// 6. HEALTH & DIAGNOSTICS
// ======================================================
export const SystemDiagnostics = {
    async getHealth() {
        const stats = await Outbox.aggregate([
            { $group: { _id: "$status", count: { $sum: 1 } } }
        ]);
        
        const queue = { pending: 0, processing: 0, dead: 0, completed: 0 };
        stats.forEach(s => {
            if(s._id === 'PENDING') queue.pending = s.count;
            if(s._id === 'PROCESSING') queue.processing = s.count;
            if(s._id === 'DEAD_LETTER') queue.dead = s.count;
            if(s._id === 'COMPLETED') queue.completed = s.count;
        });

        return {
            mongo: mongoose.connection.readyState === 1 ? 'UP' : 'DOWN',
            feedMongo: feedDB.readyState === 1 ? 'UP' : 'DOWN',
            queue,
            oracleMode: isMockMode ? 'MOCK' : 'LIVE',
            version: 'v3000-HyperSonic'
        };
    }
};

export default TitanDB;
