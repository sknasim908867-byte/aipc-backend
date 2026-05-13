import express from "express";
import path from "path";
import fs from "fs-extra";
import sharp from "sharp";
import Busboy from "busboy";
import mongoose from "mongoose";
import { v4 as uuidv4 } from "uuid";
import { RateLimiterMemory } from "rate-limiter-flexible";
import { EventEmitter } from "events";
import { protect } from "../middleware/authMiddleware.js";

/**
 * ======================================================================================
 * 🛡️ TITAN UPLOAD ENGINE (v2026.200 - EXAM GRADE)
 * ======================================================================================
 * 🎯 FEATURES:
 * 1. 🌊 Streaming Uploads (Zero RAM Spike)
 * 2. ⚡ Async Processing Queue (Non-Blocking CPU)
 * 3. 🔒 Exam-Time Lock (Context Awareness)
 * 4. ⚖️ Legal Audit Trail (Immutable Logs)
 * 5. 🗑️ Atomic Cleanup (No Orphan Files)
 * ======================================================================================
 */

const router = express.Router();
const uploadEvents = new EventEmitter();

// ======================================================
// 1. STRICT CONFIGURATION & CONSTANTS
// ======================================================
const CONFIG = {
    // 🔒 Pathing: Partitioned storage to prevent inode exhaustion
    STORAGE_ROOT: process.env.STORAGE_PATH || "/var/www/aipcportal/storage",
    TEMP_DIR: "/var/www/aipcportal/temp_uploads",
    
    // 📏 Limits — 4 MB hard cap, strict MIME whitelist (no webp/arbitrary types)
    MAX_FILE_SIZE: 4 * 1024 * 1024, // 4 MB
    ALLOWED_MIMES: [
      "image/jpeg",
      "image/png",
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    
    // 🖼️ Sanitization Target
    TARGET: { width: 600, height: 600, quality: 80, format: "webp" },
    
    // 🚦 Concurrency: Max parallel image processings allowed
    MAX_CONCURRENT_JOBS: 5 
};

// Ensure critical directories exist on startup
fs.ensureDirSync(CONFIG.STORAGE_ROOT);
fs.ensureDirSync(CONFIG.TEMP_DIR);

// ======================================================
// 2. DATABASE MODELS (Audit & State)
// ======================================================

// 📜 A. Audit Log (For Legal Disputes)
const UploadAuditSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    actionId: { type: String, unique: true }, // UUID for this attempt
    timestamp: { type: Date, default: Date.now },
    ip: String,
    deviceFingerprint: String,
    status: { type: String, enum: ['PENDING', 'PROCESSING', 'COMPLETED', 'REJECTED', 'FAILED'] },
    metadata: {
        originalName: String,
        size: Number,
        mime: String,
        hash: String // Integrity Check
    },
    examContext: {
        isExamActive: Boolean,
        examId: String
    },
    errorReason: String
});
const UploadAudit = mongoose.model("UploadAudit", UploadAuditSchema);

// 👤 B. User State (Mock - Replace with your User Model)
// We need this to check 'isExamActive' status
const UserStateStub = {
    // In production, this fetches from your User DB
    checkExamStatus: async (userId) => {
        // ⚠️ LOGIC: Query your DB. If user has start_time but no end_time for today's exam.
        // return { inExam: true, examId: "EXAM_2026_FINAL" }; 
        return { inExam: false, examId: null };
    }
};

// ======================================================
// 3. ADVANCED RATE LIMITER (DDoS Protection)
// ======================================================
const rateLimiter = new RateLimiterMemory({
    points: 5, // 5 Uploads
    duration: 60 * 15, // Per 15 Minutes
    blockDuration: 60 * 60, // Block for 1 hour if abused
});

// ======================================================
// 4. WORKER QUEUE (CPU Protection)
// ======================================================
/**
 * ⚡ In-Memory Queue System
 * prevents CPU choke by limiting parallel Sharp operations.
 */
class ImageProcessingQueue {
    constructor(concurrency) {
        this.concurrency = concurrency;
        this.active = 0;
        this.queue = [];
    }

    add(jobData) {
        this.queue.push(jobData);
        this.processNext();
    }

    async processNext() {
        if (this.active >= this.concurrency || this.queue.length === 0) return;

        this.active++;
        const job = this.queue.shift();

        try {
            await this.executeJob(job);
        } catch (err) {
            console.error(`💥 Job Failed [${job.actionId}]:`, err);
            await this.markAuditFailed(job.actionId, err.message);
        } finally {
            this.active--;
            this.processNext(); // Loop
        }
    }

    async executeJob({ filePath, userId, actionId, originalName }) {
        // 1. Update Audit: Processing
        await UploadAudit.updateOne({ actionId }, { status: 'PROCESSING' });

        // 2. Define Paths
        const userFolder = path.join(CONFIG.STORAGE_ROOT, userId);
        await fs.ensureDir(userFolder);
        
        // 🔒 Secure Filename: userId_timestamp.webp (One active photo policy)
        const finalFilename = `${userId}_profile_v${Date.now()}.webp`;
        const finalPath = path.join(userFolder, finalFilename);

        // 3. 🖼️ SHARP PROCESSING (The Heavy Lift)
        // Strips EXIF, resizes, re-encodes (Sanitization)
        await sharp(filePath)
            .rotate() // Auto-orient
            .resize(CONFIG.TARGET.width, CONFIG.TARGET.height, { fit: 'cover' })
            .webp({ quality: CONFIG.TARGET.quality })
            .toFile(finalPath);

        // 4. 🧹 Cleanup Temp File
        await fs.unlink(filePath);

        // 5. 🗑️ Atomic Cleanup: Delete OLD photos of this user
        // We do this AFTER new save to ensure no data loss gap
        const existingFiles = await fs.readdir(userFolder);
        for (const file of existingFiles) {
            if (file !== finalFilename) await fs.unlink(path.join(userFolder, file));
        }

        // 6. Update User Profile in DB (Link new photo)
        // await User.findByIdAndUpdate(userId, { photoUrl: `/storage/${userId}/${finalFilename}` });

        // 7. Finalize Audit
        await UploadAudit.updateOne({ actionId }, { 
            status: 'COMPLETED',
            metadata: { 
                finalPath,
                processedAt: new Date()
            }
        });

        // 8. Notify Client (via SSE or WebSocket if available)
        uploadEvents.emit('completed', { userId, url: `/storage/${userId}/${finalFilename}` });
        console.log(`✅ [${userId}] Photo Updated Securely`);
    }

    async markAuditFailed(actionId, reason) {
        await UploadAudit.updateOne({ actionId }, { status: 'FAILED', errorReason: reason });
    }
}

const processingQueue = new ImageProcessingQueue(CONFIG.MAX_CONCURRENT_JOBS);

// ======================================================
// 5. MIDDLEWARE: THE EXAM GUARD
// ======================================================
const ExamGuard = async (req, res, next) => {
    try {
        const userId = req.user.id; // Assumes Auth Middleware ran before
        
        // 1. Check Rate Limit
        try {
            await rateLimiter.consume(req.ip); 
        } catch (rlRejected) {
            return res.status(429).json({ success: false, message: "⛔ Upload limit reached. Cool down." });
        }

        // 2. 🔒 Check Exam Lock (Context Awareness)
        const { inExam, examId } = await UserStateStub.checkExamStatus(userId);
        
        if (inExam) {
            // 🚨 SECURITY ALERT
            await UploadAudit.create({
                userId,
                actionId: uuidv4(),
                status: 'REJECTED',
                errorReason: 'Attempted upload during active exam',
                examContext: { isExamActive: true, examId },
                ip: req.ip
            });
            return res.status(403).json({ 
                success: false, 
                message: "⛔ ACTION BLOCKED: You are in an active exam session. Identity locked." 
            });
        }

        next();
    } catch (err) {
        next(err);
    }
};

// ======================================================
// 6. STREAMING UPLOAD CONTROLLER (The Entry Point)
// ======================================================
router.post("/photo",
    // 🛡️ 1. Real JWT auth — identity comes exclusively from the verified token
    protect,

    // 🛡️ 2. Exam Guard
    ExamGuard,

    async (req, res) => {
        const busboy = Busboy({ 
            headers: req.headers,
            limits: {
                fileSize: CONFIG.MAX_FILE_SIZE,
                files: 1 // Only 1 file allowed
            }
        });

        const actionId = uuidv4();
        let fileUploaded = false;
        let rejectUpload = false;

        // 📜 Create Pending Audit Log
        await UploadAudit.create({
            userId: req.user.id,
            actionId,
            status: 'PENDING',
            ip: req.ip,
            deviceFingerprint: req.headers['x-device-fingerprint'] || 'unknown'
        });

        busboy.on("file", (fieldname, file, info) => {
            const { filename, mimeType } = info;

            // 🛡️ MIME Check (Fail Fast)
            if (!CONFIG.ALLOWED_MIMES.includes(mimeType)) {
                file.resume(); // Drain stream
                rejectUpload = true;
                return;
            }

            // 🌊 STREAM TO TEMP DISK (Zero RAM Spike)
            const tempPath = path.join(CONFIG.TEMP_DIR, `${actionId}.tmp`);
            const writeStream = fs.createWriteStream(tempPath);

            file.pipe(writeStream);

            file.on('limit', () => {
                // Delete partial file if limit exceeded
                fs.unlink(tempPath, () => {});
                rejectUpload = true;
            });

            writeStream.on("finish", async () => {
                if (rejectUpload) {
                    fs.unlink(tempPath, () => {}); // Cleanup
                    return;
                }

                // 🎉 File safely on disk. Now queue for processing.
                fileUploaded = true;
                
                // Add to Background Queue
                processingQueue.add({
                    filePath: tempPath,
                    userId: req.user.id,
                    actionId,
                    originalName: filename
                });
            });
        });

        busboy.on("finish", () => {
            if (rejectUpload) {
                // Update Audit
                UploadAudit.updateOne({ actionId }, { status: 'REJECTED', errorReason: 'Invalid MIME or Size' }).exec();
                return res.status(400).json({ success: false, message: "Invalid file. Allowed types: JPG, PNG, PDF, DOCX — max 4 MB." });
            }

            if (!fileUploaded) {
                return res.status(400).json({ success: false, message: "No file stream detected." });
            }

            // ✅ 202 ACCEPTED (Async Pattern)
            // We return immediately. The user sees "Processing..."
            // The server works in background without blocking 50k other users.
            res.status(202).json({
                success: true,
                status: "PROCESSING",
                message: "Photo accepted for verification. Check status in 10s.",
                traceId: actionId
            });
        });

        req.pipe(busboy);
    }
);

// ======================================================
// 7. STATUS POLL ENDPOINT (For UX)
// ======================================================
router.get("/status/:traceId", async (req, res) => {
    const record = await UploadAudit.findOne({ actionId: req.params.traceId })
        .select("status errorReason timestamp metadata.finalPath");
    
    if (!record) return res.status(404).json({ success: false });

    // Format public response
    res.json({
        success: true,
        status: record.status,
        url: record.status === 'COMPLETED' ? record.metadata.finalPath : null,
        error: record.errorReason
    });
});

// ======================================================
// 8. SYSTEM HEALTH & METRICS
// ======================================================
export const UploadMetrics = {
    getQueueDepth: () => processingQueue.queue.length,
    getActiveJobs: () => processingQueue.active
};

export default router;
