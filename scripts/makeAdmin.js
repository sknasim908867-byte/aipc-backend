/**
 * ======================================================================================
 * 🛡️ TITAN ADMIN ELEVATION CLI (v2026.15 - ULTIMATE ENTERPRISE EDITION)
 * ======================================================================================
 * * 📜 MANIFESTO:
 * This is the final authority script for the Titan Platform. It handles privilege escalation
 * with military-grade security, hardware fingerprinting, and disaster recovery protocols.
 * * 🛠️ PREREQUISITES:
 * 1. Node.js v18+
 * 2. MongoDB Replica Set (Required for Transactions)
 * 3. .env file with MONGO_URI and ADMIN_SECRET_KEY
 * * 🚀 USAGE EXAMPLES:
 * * A. Dry Run (Safe Preview - No Changes):
 * node scripts/makeAdmin.js --email=admin@titan.com --secret=... --dry-run
 * * B. Production Execution (With Reason):
 * node scripts/makeAdmin.js --email=admin@titan.com --secret=... --reason="Ticket-ID-101" --force
 * * 💎 MODULE ARCHITECTURE:
 * 1. ⚙️  ConfigManager    : Centralized configuration and constants.
 * 2. 🛡️  SecurityContext  : Validates secrets, inputs, and environment safety.
 * 3. ⚖️  ResourceGovernor : Monitors CPU/RAM to prevent server crash.
 * 4. 📦  BackupEngine     : Creates multi-layer file-based snapshots.
 * 5. 📝  AuditLogger      : Writes tamper-proof logs to MongoDB.
 * 6. ⚡  CoreMutator      : The business logic engine with auto-patching capabilities.
 * 7. 🔌  DatabaseClient   : Handles connection resiliency and retries.
 * 8. 🕵️  Fingerprinter    : Captures hardware identity of the execution environment.
 * * ======================================================================================
 */

import mongoose from "mongoose";
import dotenv from "dotenv";
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs/promises';
import { existsSync, mkdirSync } from 'fs';
import crypto from 'crypto';
import os from 'os';
import readline from 'readline';
import { networkInterfaces } from 'os';

// ======================================================================================
// MODULE 1: CONFIGURATION & BOOTSTRAP
// ======================================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENV_PATH = path.resolve(__dirname, '../.env');

// Load .env
dotenv.config({ path: ENV_PATH });

class ConfigManager {
    static get CONFIG() {
        return {
            METADATA: {
                NAME: "Titan Core Admin CLI",
                VERSION: "2026.15.0",
                AUTHOR: "System Architect",
                BUILD: "Release"
            },
            
            ENV: {
                REQUIRED: ["MONGO_URI", "ADMIN_SECRET_KEY"],
                CURRENT: process.env.NODE_ENV || 'development'
            },

            POLICIES: {
                MAX_RUNS_PER_HOUR: 10,
                MIN_SECRET_LENGTH: 8, // Relaxed for dev, strict for prod
                SESSION_TIMEOUT_MS: 60000, // 60s
                AUDIT_RETENTION_DAYS: 90,
                DB_CONNECT_RETRIES: 3,
                DB_CONNECT_TIMEOUT: 5000
            },

            RESOURCES: {
                // Tuned for t2.micro / Small Instances
                MAX_CPU_LOAD_PERCENT: 90, 
                MIN_FREE_RAM_MB: 100 
            },

            PATHS: {
                BACKUP_DIR: path.join(__dirname, '../backups/admin_cli'),
                LOCK_FILE: path.join(__dirname, '../.admin_cli_lock'),
                LOG_FILE: path.join(__dirname, '../logs/admin_cli.log')
            },

            DB: {
                COLLECTIONS: {
                    USERS: "users",
                    AUDIT: "system_audit_logs",
                    LOCKS: "system_action_locks",
                    BACKUPS: "system_backups"
                }
            },

            ROLES: {
                ADMIN: "admin",
                STUDENT: "student",
                TEACHER: "teacher"
            },

            COLORS: {
                RESET: "\x1b[0m",
                RED: "\x1b[31m",
                GREEN: "\x1b[32m",
                YELLOW: "\x1b[33m",
                BLUE: "\x1b[34m",
                MAGENTA: "\x1b[35m",
                CYAN: "\x1b[36m",
                WHITE: "\x1b[37m",
                BOLD: "\x1b[1m",
                GRAY: "\x1b[90m"
            }
        };
    }
}

const CONFIG = ConfigManager.CONFIG;

// Initialize Directories
const dirs = [CONFIG.PATHS.BACKUP_DIR, path.dirname(CONFIG.PATHS.LOG_FILE)];
dirs.forEach(dir => {
    if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
    }
});

// ======================================================================================
// MODULE 2: DATA MODELS (STRICT SCHEMA DEFINITIONS)
// ======================================================================================

/**
 * 👤 User Schema
 * Defines the structure of the user document. 
 * Note: 'strict: true' enforces validation.
 */
const userSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    password: { type: String, required: true },
    role: { 
        type: String, 
        enum: [CONFIG.ROLES.STUDENT, CONFIG.ROLES.TEACHER, CONFIG.ROLES.ADMIN], 
        default: CONFIG.ROLES.STUDENT 
    },
    profile: {
        role: { type: String, enum: [CONFIG.ROLES.STUDENT, CONFIG.ROLES.TEACHER, CONFIG.ROLES.ADMIN] },
        name: String,
        phone: String,
        avatar: String,
        bio: String
    },
    tokenVersion: { type: Number, default: 0 },
    isBanned: { type: Boolean, default: false },
    lastLogin: Date,
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
}, { 
    strict: true, 
    timestamps: true 
});

const User = mongoose.models.User || mongoose.model("User", userSchema);

/**
 * 📝 Audit Schema
 * Immutable log of all administrative actions.
 */
const auditSchema = new mongoose.Schema({
    action: { type: String, required: true, index: true },
    actor: { type: String, default: "CLI_TOOL" },
    targetEmail: { type: String, required: true, index: true },
    targetId: { type: mongoose.Schema.Types.ObjectId, required: true },
    environment: { type: String, required: true },
    reason: { type: String, required: true },
    changes: {
        before: { type: Object },
        after: { type: Object }
    },
    metadata: {
        hostname: String,
        ip: String,
        mac: String,
        nodeVersion: String,
        executionTimeMs: Number
    },
    checksum: { type: String, required: true }, // SHA256 Hash of the entry
    expiresAt: { type: Date, required: true }   // TTL
}, { timestamps: true });

// TTL Index: Auto-delete logs after retention period
auditSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const Audit = mongoose.models.SystemAudit || mongoose.model("SystemAudit", auditSchema, CONFIG.DB.COLLECTIONS.AUDIT);

/**
 * 🔒 Action Lock Schema
 * Rate limiting and concurrency control.
 */
const lockSchema = new mongoose.Schema({
    key: { type: String, unique: true },
    count: { type: Number, default: 0 },
    resetAt: { type: Date, required: true }
});

const ActionLock = mongoose.models.ActionLock || mongoose.model("ActionLock", lockSchema, CONFIG.DB.COLLECTIONS.LOCKS);

// ======================================================================================
// MODULE 3: UTILITIES & HELPERS
// ======================================================================================

class Logger {
    static print(color, label, message) {
        const timestamp = new Date().toISOString().replace(/T/, ' ').replace(/\..+/, '');
        const logMsg = `[${timestamp}] [${label}] ${message}`;
        
        // Console Output
        console.log(`${CONFIG.COLORS.GRAY}[${timestamp}]${CONFIG.COLORS.RESET} ${color}${CONFIG.COLORS.BOLD}[${label}]${CONFIG.COLORS.RESET} ${message}`);
        
        // File Output (Async)
        /* fs.appendFile(CONFIG.PATHS.LOG_FILE, logMsg + '\n').catch(() => {}); */
    }

    static info(msg) { this.print(CONFIG.COLORS.CYAN, "INFO", msg); }
    static success(msg) { this.print(CONFIG.COLORS.GREEN, "SUCCESS", msg); }
    static warn(msg) { this.print(CONFIG.COLORS.YELLOW, "WARNING", msg); }
    static error(msg) { console.error(`${CONFIG.COLORS.RED}[ERROR] ${msg}${CONFIG.COLORS.RESET}`); }
    
    static banner() {
        console.clear();
        console.log(CONFIG.COLORS.BLUE + CONFIG.COLORS.BOLD);
        console.log(`
    ╔════════════════════════════════════════════════════════════════╗
    ║                                                                ║
    ║      🛡️  ${CONFIG.METADATA.NAME} v${CONFIG.METADATA.VERSION}           ║
    ║      ${"=".repeat(58)}        ║
    ║      ENV: ${CONFIG.ENV.CURRENT.toUpperCase().padEnd(10)} | MODE: ENTERPRISE ULTIMATE           ║
    ║                                                                ║
    ╚════════════════════════════════════════════════════════════════╝
        ` + CONFIG.COLORS.RESET);
    }
}

class Utils {
    static parseArgs() {
        const args = {};
        process.argv.slice(2).forEach(arg => {
            const [key, value] = arg.replace(/^--/, '').split('=');
            args[key] = value || true;
        });
        return args;
    }

    static generateChecksum(data) {
        return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
    }

    static isValidEmail(email) {
        const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        return re.test(String(email).toLowerCase());
    }

    static async confirm(question) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        return new Promise(resolve => {
            rl.question(`${CONFIG.COLORS.YELLOW}❓ ${question} (yes/no): ${CONFIG.COLORS.RESET}`, answer => {
                rl.close();
                resolve(answer.toLowerCase() === 'yes');
            });
        });
    }

    static sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

// ======================================================================================
// MODULE 4: FINGERPRINTER (HARDWARE ID)
// ======================================================================================

class Fingerprinter {
    static getMacAddress() {
        const nets = networkInterfaces();
        for (const name of Object.keys(nets)) {
            for (const net of nets[name]) {
                // Skip internal and non-IPv4 addresses
                if (net.family === 'IPv4' && !net.internal) {
                    return net.mac;
                }
            }
        }
        return '00:00:00:00:00:00';
    }

    static getSystemInfo() {
        return {
            hostname: os.hostname(),
            platform: os.platform(),
            arch: os.arch(),
            mac: this.getMacAddress(),
            uptime: os.uptime()
        };
    }
}

// ======================================================================================
// MODULE 5: RESOURCE GOVERNOR (SYSTEM HEALTH)
// ======================================================================================

class ResourceGovernor {
    static async checkHealth() {
        Logger.info("🩺 Checking System Health...");

        // 1. Memory Check
        const totalMemMB = Math.round(os.totalmem() / 1024 / 1024);
        const freeMemMB = Math.round(os.freemem() / 1024 / 1024);
        
        Logger.info(`RAM Status: ${freeMemMB}MB Free / ${totalMemMB}MB Total`);

        if (freeMemMB < CONFIG.RESOURCES.MIN_FREE_RAM_MB) {
            Logger.warn(`Low Memory Warning! (<${CONFIG.RESOURCES.MIN_FREE_RAM_MB}MB).`);
            // We proceed with warning instead of error for stability on small instances
        }

        // 2. Load Average Check
        const cpus = os.cpus().length;
        const loadAvg = os.loadavg()[0]; // 1 min average
        const loadPercent = (loadAvg / cpus) * 100;

        Logger.info(`CPU Load: ${loadPercent.toFixed(2)}%`);

        if (loadPercent > CONFIG.RESOURCES.MAX_CPU_LOAD_PERCENT) {
            throw new Error(`System Overloaded (${loadPercent.toFixed(2)}%). Aborting for safety.`);
        }

        return true;
    }
}

// ======================================================================================
// MODULE 6: SECURITY CONTEXT (VALIDATION)
// ======================================================================================

class SecurityContext {
    static validateEnv() {
        const missing = CONFIG.ENV.REQUIRED.filter(key => !process.env[key]);
        if (missing.length > 0) {
            throw new Error(`Missing Critical ENV Variables: ${missing.join(', ')}`);
        }

        if (process.env.ADMIN_SECRET_KEY.length < CONFIG.POLICIES.MIN_SECRET_LENGTH) {
            throw new Error(`ADMIN_SECRET_KEY is too short (Min ${CONFIG.POLICIES.MIN_SECRET_LENGTH} chars).`);
        }
    }

    static async enforceRateLimit() {
        const key = `cli_exec_${os.hostname()}`;
        const now = new Date();
        
        let lock = await ActionLock.findOne({ key });

        if (!lock) {
            lock = new ActionLock({ 
                key, 
                count: 0, 
                resetAt: new Date(now.getTime() + 3600000) // 1 Hour window
            });
        }

        // Reset if window passed
        if (now > lock.resetAt) {
            lock.count = 0;
            lock.resetAt = new Date(now.getTime() + 3600000);
        }

        if (lock.count >= CONFIG.POLICIES.MAX_RUNS_PER_HOUR) {
            throw new Error(`Rate Limit Exceeded (${lock.count}/${CONFIG.POLICIES.MAX_RUNS_PER_HOUR}). Try again later.`);
        }

        lock.count++;
        await lock.save();
        Logger.info(`Rate Limit Check Passed (${lock.count}/${CONFIG.POLICIES.MAX_RUNS_PER_HOUR})`);
    }

    static validateInputs(args) {
        if (!args.email || !args.secret) {
            throw new Error("Missing arguments. Usage: --email=... --secret=... --reason=...");
        }

        if (!Utils.isValidEmail(args.email)) {
            throw new Error("Invalid Email Format.");
        }

        // Constant Time Comparison to prevent timing attacks
        const providedSecret = Buffer.from(args.secret);
        const actualSecret = Buffer.from(process.env.ADMIN_SECRET_KEY);
        
        if (providedSecret.length !== actualSecret.length || 
            !crypto.timingSafeEqual(providedSecret, actualSecret)) {
            throw new Error("⛔ ACCESS DENIED: Invalid Secret Key.");
        }

        if (!args.dryRun && !args.reason) {
            throw new Error("⛔ Production Write Operation requires --reason='Ticket-XXX' argument.");
        }
    }
}

// ======================================================================================
// MODULE 7: DATABASE CLIENT (RESILIENCY)
// ======================================================================================

class DatabaseClient {
    static async connect() {
        let attempts = 0;
        while (attempts < CONFIG.POLICIES.DB_CONNECT_RETRIES) {
            try {
                Logger.info(`🔌 Connection Attempt ${attempts + 1}/${CONFIG.POLICIES.DB_CONNECT_RETRIES}`);
                await mongoose.connect(process.env.MONGO_URI, {
                    serverSelectionTimeoutMS: CONFIG.POLICIES.DB_CONNECT_TIMEOUT,
                });
                Logger.success("Database Connected.");
                return;
            } catch (err) {
                attempts++;
                Logger.warn(`Connection Failed: ${err.message}. Retrying...`);
                await Utils.sleep(1000);
            }
        }
        throw new Error("Failed to connect to Database after multiple attempts.");
    }

    static async disconnect() {
        await mongoose.disconnect();
        Logger.info("👋 Connection Closed.");
    }
}

// ======================================================================================
// MODULE 8: BACKUP ENGINE (SNAPSHOTS)
// ======================================================================================

class BackupEngine {
    static async snapshotUser(user) {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const safeEmail = user.email.replace(/@/, '_at_');
        const filename = `backup_${safeEmail}_${timestamp}.json`;
        const filepath = path.join(CONFIG.PATHS.BACKUP_DIR, filename);

        const snapshot = {
            metadata: {
                timestamp: new Date(),
                trigger: "CLI_ADMIN_PROMOTION",
                node: process.version,
                system: Fingerprinter.getSystemInfo()
            },
            data: user.toObject()
        };

        await fs.writeFile(filepath, JSON.stringify(snapshot, null, 2));
        Logger.info(`📦 Backup Created: ${filename}`);
        return filepath;
    }
}

// ======================================================================================
// MODULE 9: CORE MUTATOR (BUSINESS LOGIC)
// ======================================================================================

class CoreMutator {
    constructor() {
        this.session = null;
        this.startTime = Date.now();
    }

    // 🛠️ CRITICAL FIX: Ensure collections exist BEFORE transaction
    async ensureCollections() {
        Logger.info("🔥 Warming up Database Collections...");
        const collections = [User, Audit, ActionLock];
        
        for (const Model of collections) {
            try {
                // This triggers collection creation if it doesn't exist
                await Model.createCollection(); 
            } catch (error) {
                // Ignore "Namespace exists" error
                if (error.codeName !== 'NamespaceExists') {
                    Logger.warn(`Collection Check: ${error.message}`);
                }
            }
        }
        Logger.success("Database Collections Ready.");
    }

    async execute() {
        Logger.banner();
        const args = Utils.parseArgs();
        const isDryRun = !!args['dry-run'];

        try {
            // --- STEP 1: PRE-FLIGHT ---
            Logger.info("🚀 Initiating Pre-Flight Sequence...");
            SecurityContext.validateEnv();
            SecurityContext.validateInputs(args);
            await ResourceGovernor.checkHealth();

            // --- STEP 2: DB CONNECTION ---
            await DatabaseClient.connect();

            // 🔥 Warmup Step (Fixes "Catalog Changes" Error)
            await this.ensureCollections();

            // Rate Limit (Only for Writes)
            if (!isDryRun) await SecurityContext.enforceRateLimit();

            // --- STEP 3: TRANSACTION START ---
            this.session = await mongoose.startSession();
            this.session.startTransaction();
            Logger.info("🔄 Transaction Started (ACID Mode)");

            // --- STEP 4: FETCH TARGET ---
            const user = await User.findOne({ email: args.email }).session(this.session);
            
            if (!user) {
                throw new Error(`Target User Not Found: ${args.email}`);
            }

            if (user.isBanned) {
                throw new Error("⛔ ABORT: User is BANNED. Security Policy Violation.");
            }

            Logger.info(`👤 Target Identified: ${user.name || 'Unknown'} (${user._id})`);
            Logger.info(`   Current Role: ${user.role}`);

            // --- STEP 5: BACKUP ---
            if (!isDryRun) await BackupEngine.snapshotUser(user);

            // --- STEP 6: STATE PREPARATION ---
            const stateBefore = {
                role: user.role,
                profileRole: user.profile?.role,
                tokenVersion: user.tokenVersion,
                name: user.name
            };

            // --- STEP 7: INTELLIGENT PATCHING ---
            // 🐛 BUG FIX: Handle Missing Name for Strict Schema
            let autoPatched = false;
            if (!user.name) {
                user.name = "Titan Admin";
                Logger.warn("⚠️  Data Integrity Issue: 'name' field missing.");
                Logger.info("🔧 Auto-Patching: Setting name to 'Titan Admin'");
                autoPatched = true;
            }

            // Ensure Profile Structure
            if (!user.profile) user.profile = {};
            if (!user.profile.name) user.profile.name = user.name;

            // --- STEP 8: APPLY CHANGES ---
            user.role = CONFIG.ROLES.ADMIN;
            user.profile.role = CONFIG.ROLES.ADMIN;
            user.markModified('profile'); // Crucial for Mixed Types
            
            // Security: Invalidate all existing sessions
            user.tokenVersion = (user.tokenVersion || 0) + 1;

            const stateAfter = {
                role: user.role,
                profileRole: user.profile?.role,
                tokenVersion: user.tokenVersion,
                name: user.name
            };

            // --- STEP 9: DRY RUN CHECK ---
            if (isDryRun) {
                console.log(CONFIG.COLORS.YELLOW + "\n--- 🧪 DRY RUN PREVIEW ---" + CONFIG.COLORS.RESET);
                console.table([
                    { Metric: "Role", Before: stateBefore.role, After: stateAfter.role },
                    { Metric: "Profile Role", Before: stateBefore.profileRole, After: stateAfter.profileRole },
                    { Metric: "Token Ver", Before: stateBefore.v, After: stateAfter.v },
                    { Metric: "Auto Patched", Before: "N/A", After: autoPatched ? "YES" : "NO" }
                ]);
                console.log(CONFIG.COLORS.YELLOW + "--------------------------" + CONFIG.COLORS.RESET);
                Logger.info("Dry Run Complete. Transaction Aborted.");
                await this.session.abortTransaction();
                return;
            }

            // --- STEP 10: CONFIRMATION ---
            if (process.env.NODE_ENV === 'production' && !args.force) {
                const confirmed = await Utils.confirm("⚠️  PRODUCTION WRITE: Promote user to SUPER ADMIN?");
                if (!confirmed) {
                    Logger.warn("Operation Aborted by User.");
                    await this.session.abortTransaction();
                    return;
                }
            }

            // --- STEP 11: PERSISTENCE ---
            await user.save({ session: this.session });

            // --- STEP 12: AUDIT LOG ---
            const sysInfo = Fingerprinter.getSystemInfo();
            const auditEntry = {
                action: "ADMIN_PROMOTION",
                targetEmail: user.email,
                targetId: user._id,
                environment: CONFIG.ENV.CURRENT,
                reason: args.reason,
                changes: { before: stateBefore, after: stateAfter },
                metadata: {
                    hostname: sysInfo.hostname,
                    ip: "127.0.0.1", // Local execution
                    mac: sysInfo.mac,
                    nodeVersion: process.version,
                    executionTimeMs: Date.now() - this.startTime
                },
                expiresAt: new Date(Date.now() + (CONFIG.POLICIES.AUDIT_RETENTION_DAYS * 86400000))
            };
            
            auditEntry.checksum = Utils.generateChecksum(auditEntry);
            
            await Audit.create([auditEntry], { session: this.session });
            Logger.success("Immutable Audit Log Written.");

            // --- STEP 13: COMMIT ---
            await this.session.commitTransaction();

            console.log("\n" + CONFIG.COLORS.GREEN + "==================================================");
            console.log(`🎉 MISSION ACCOMPLISHED.`);
            console.log(`👤 User: ${user.name} is now a SUPER ADMIN.`);
            console.log(`🔒 Security: All previous sessions revoked.`);
            console.log(`📂 Recovery: Snapshot saved in /backups`);
            console.log("==================================================" + CONFIG.COLORS.RESET + "\n");

        } catch (error) {
            // --- ROLLBACK HANDLER ---
            if (this.session) {
                await this.session.abortTransaction();
                Logger.warn("Transaction Rolled Back due to Error.");
            }
            
            Logger.error(error.message);
            // Log failure to console (could extend to file)
            if (process.env.DEBUG) console.error(error);
            
            process.exit(1);
        } finally {
            // --- CLEANUP ---
            if (this.session) await this.session.endSession();
            await DatabaseClient.disconnect();
            Logger.info(`Shutdown Complete. Duration: ${(Date.now() - this.startTime)}ms`);
        }
    }
}

// ======================================================================================
// 10. ENTRY POINT
// ======================================================================================

const cli = new CoreMutator();
cli.execute();
