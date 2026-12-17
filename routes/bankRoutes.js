/**
 * ======================================================================================
 * 🛣️ BANK ROUTER (v2100.STABLE - PRODUCTION READY)
 * ======================================================================================
 * * 🎯 Purpose: Central hub for all Question Bank API endpoints.
 * * 🛠️ FIXES APPLIED:
 * * 1. Initialization Order: 'express.Router()' moved to top to fix ReferenceError.
 * * 2. Route Ordering: Static routes (e.g., /all, /inspect) placed BEFORE dynamic (/:id).
 * * 3. Completeness: Added missing Granular Edit & System routes from Controller.
 * * 4. File Upload: Multer configured for '/upload'.
 * * ======================================================================================
 */

import express from "express";
import multer from "multer"; 

// ✅ Middleware
import { protect, optionalAuth } from "../middleware/authMiddleware.js"; // 'admin' removed as requested

// ✅ Controller Imports (All Functions)
import {
    // Core CRUD
    uploadBank,
    getAllBanks,
    getBankById,
    updateBank,
    deleteBank,
    getQuarantine,
    restoreBank,
    
    // Granular Editing (Single Question)
    updateQuestionInBank,
    deleteSingleQuestion,
    addQuestionToBank,

    // Practice Engine
    getPracticeQuestions,
    resetPracticeSession,
    getSampleQuestions,

    // Tools & Utils
    cloneBank,
    bulkImport,
    exportBank,
    getMostRepeatedAnalytics,
    cleanJunk,
    updateStatus,
    bulkBankActions,
    getSystemStats,
    repairBankData,
    syncCloudData,
    getSecureBankUrl,

    // Image Upload
    uploadQuestionImage,
    updateBankThumbnail,

    // Debuggers
    inspectBankData,
    viewBankRawData,
    inspectBankStructure,

    // Social Sharing
    shareBank,
    importBankFromPost,
    getUserBankActivity,
    getBankImporters,

    // External Share & Invite Link
    getBankSharePreview,
    importBankViaInvite,

    // Paid Access
    setBankPaidConfig,
    purchaseBankAccess,
    unlockBank,
    adminReviewBank,

    // Un-Import (Step 5 — New Security)
    removeImportedBank
} from "../controllers/bankController.js";

// 🚀 INITIALIZATION (MUST BE HERE)
const router = express.Router();

// 📂 Multer Configuration
const upload = multer({
    dest: "uploads/",
    limits: { fileSize: 5 * 1024 * 1024 }, // client max 4MB PDF → gzipped payload cap
});

// 🖼️ Multer for image uploads — memory storage, 2MB limit (sharp handles compression)
const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Only JPEG / PNG / WebP images allowed'), false);
        }
    }
});

// ==================================================================================
// 🌐 0a. SOCIAL SHARING ROUTES (static — must be before /:id)
// ==================================================================================

// Share a bank to social feed
router.post("/:id/share", protect, shareBank);

// Get all users who imported a bank (for the importers modal) — optionalAuth so all users can view
router.get("/:id/importers", optionalAuth, getBankImporters);

// 🔗 External Share Card preview (PUBLIC — no auth needed for share card display)
router.get("/:id/share-preview", getBankSharePreview);

// 📥 Import bank via invite link (authenticated)
router.post("/:id/invite-import", protect, importBankViaInvite);

// Paid config toggle (free ↔ paid)
router.patch("/:id/paid-config", protect, setBankPaidConfig);

// Purchase full access with gold coins
router.post("/:id/purchase", protect, purchaseBankAccess);

// Dual-currency unlock: 5 Silver (priority) or 0.05 Gold — atomic ledger (BankPurchase)
router.post("/:id/unlock", protect, unlockBank);

// Admin: approve or remove a reported bank
router.post("/:id/admin-action", protect, adminReviewBank);

// Import a bank from a feed post (after reward ad gate on frontend)
// Note: "post" here is a path literal, not conflicting with /:id
router.post("/post/:postId/import", protect, importBankFromPost);

// Get current user's bank activity (shares/imports/reposts from R2)
router.get("/activity/me", protect, getUserBankActivity);

// ==================================================================================
// 🕵️ 0. DEBUG & INSPECTION ROUTES (MUST BE AT TOP)
// ==================================================================================
// These routes help you see raw data from the DB.
// They must be before /:id otherwise "inspect" will be treated as an ID.

router.get('/inspect/:id', protect, inspectBankData);
router.get('/view-raw/:id', protect, viewBankRawData);


// ==================================================================================
// 🔍 1. READ OPERATIONS (Public/Student Access)
// ==================================================================================

// Get All Banks List — requires auth so we can scope to the logged-in user
// Supports query params: page, limit, search, category, scope
router.get("/quarantine", protect, getQuarantine);   // BEFORE /:id — Recycle Bin list
router.get("/",       protect, getAllBanks);        // GET /banks  (root — with query params)
router.get("/all",    protect, getAllBanks);        // GET /banks/all (legacy alias)

// GET /banks/sample?bankId=<id>&count=<n> — random preview questions (no answers)
router.get("/sample", protect, getSampleQuestions); // replaces /questions/sample

// Get Single Bank Details (Flattened for View)
// ⚠️ Dynamic ID route is placed lower down to avoid conflicts, 
// but we allow specific static gets here if needed.
router.get("/:id", protect, getBankById);


// ==================================================================================
// 📝 2. WRITE OPERATIONS (Create, Upload, Bulk Update)
// ==================================================================================

// ✅ Upload New Bank (JSON/File Support)
router.post("/upload", protect, upload.single("file"), uploadBank); 
router.post("/create", protect, upload.single("file"), uploadBank); // Alias

// 🖼️ Upload Question Image (JPEG/PNG → WebP → R2)
router.post("/image-upload", protect, imageUpload.single("image"), uploadQuestionImage);

// 🖼️ Update Bank Cover / Thumbnail (pre-compressed WebP from frontend, no sharp needed)
router.patch("/:id/thumbnail", protect, imageUpload.single("thumbnail"), updateBankThumbnail);

// ✅ Bulk Update Bank (Meta + Questions)
// This handles the "Save Changes" button from frontend
router.put("/:id", protect, updateBank);

// ✅ Un-Import: remove an imported bank from the caller's collection (does NOT delete the bank)
// Must be declared BEFORE /:id to prevent "imported" being captured as an ObjectId param.
router.delete("/imported/:id", protect, removeImportedBank);

// ✅ Delete Entire Bank (soft delete → 24h Recycle Bin)
router.delete("/:id", protect, deleteBank);
router.patch("/:id/restore", protect, restoreBank);


// ==================================================================================
// ✏️ 3. GRANULAR EDITING (Single Question Operations)
// ==================================================================================
// These routes allow editing/deleting specific questions without re-uploading everything.

router.put('/:id/questions/:questionId', protect, updateQuestionInBank);
router.delete('/:id/questions/:questionId', protect, deleteSingleQuestion);
router.post('/:id/questions', protect, addQuestionToBank);


// ==================================================================================
// 🎓 4. PRACTICE ENGINE (Student Features)
// ==================================================================================

// Start Practice Session (Smart Sampling)
router.post("/practice/:id", protect, getPracticeQuestions);

// Reset History for a Bank
router.post("/practice/reset/:id", protect, resetPracticeSession);


// ==================================================================================
// 🧬 5. ADVANCED UTILITIES (Clone, Import, Export)
// ==================================================================================

router.post("/clone/:id", protect, cloneBank);
router.post("/import", protect, bulkImport);
router.get("/export/:id", protect, exportBank);
router.post("/repair/:id", protect, repairBankData);
router.get("/secure-url/:id", protect, getSecureBankUrl);


// ==================================================================================
// 🛡️ 6. SYSTEM MAINTENANCE & ANALYTICS
// ==================================================================================

router.get("/analytics/:id", protect, getMostRepeatedAnalytics);
router.get("/system/stats", protect, getSystemStats); // Admin dashboard stats
router.delete("/maintenance/clean", protect, cleanJunk);
router.patch("/status/:id", protect, updateStatus); // Enable/Disable bank
router.post("/bulk-action", protect, bulkBankActions); // Bulk Delete/Publish
router.post("/system/sync", protect, syncCloudData);

export default router;
