/**
 * ========================================================================================================
 * 🔥 AIPC DATABASE INDEX BUILDER (v2200 - 50K USER OPTIMIZED)
 * ========================================================================================================
 * Run once: node config/dbIndex.js
 * Safe to run multiple times (createIndex is idempotent)
 *
 * INDEXES EXPLAINED:
 * - Compound {createdBy,isActive,createdAt} → getAllBanks query (most frequent)
 * - {isPublished,createdAt}                  → /api/feed query
 * - {slug}                                   → getBankById by slug
 * - Text index on title                      → search feature
 * - {studentId,bankId}                       → result lookups
 * ========================================================================================================
 */

import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();

const createIndexes = async () => {
    try {
        await mongoose.connect(process.env.MONGO_URI, {
            maxPoolSize: 5, // Minimal pool for index script
            serverSelectionTimeoutMS: 10000,
        });
        console.log("🔌 Connected to MongoDB for indexing...\n");

        const db = mongoose.connection.db;

        // ── QuestionBank Indexes ──────────────────────────────────────────────────
        const QB = db.collection("questionbanks");

        // 1. getAllBanks: user-scoped list (most frequent query)
        await QB.createIndex(
            { createdBy: 1, isActive: 1, createdAt: -1 },
            { name: "idx_owner_active_date", background: true }
        );
        console.log("✅ QuestionBank: idx_owner_active_date");

        // 2. Feed endpoint: published banks sorted by date
        await QB.createIndex(
            { isPublished: 1, createdAt: -1 },
            { name: "idx_published_date", background: true }
        );
        console.log("✅ QuestionBank: idx_published_date");

        // 3. getBankById: slug lookup (used for SEO-friendly URLs)
        await QB.createIndex(
            { slug: 1 },
            { name: "idx_slug", unique: true, background: true }
        );
        console.log("✅ QuestionBank: idx_slug");

        // 4. Text search on title + subject
        await QB.createIndex(
            { title: "text", subject: "text", tags: "text" },
            { name: "idx_text_search", background: true }
        );
        console.log("✅ QuestionBank: idx_text_search");

        // 5. Admin: filter by subject + active
        await QB.createIndex(
            { subject: 1, isActive: 1 },
            { name: "idx_subject_active", background: true }
        );
        console.log("✅ QuestionBank: idx_subject_active");

        // ── Result Indexes ────────────────────────────────────────────────────────
        const Results = db.collection("results");

        // 6. Student result lookup (most frequent)
        await Results.createIndex(
            { studentId: 1, createdAt: -1 },
            { name: "idx_student_results", background: true }
        );
        console.log("✅ Result: idx_student_results");

        // 7. Bank result analytics
        await Results.createIndex(
            { bankId: 1, createdAt: -1 },
            { name: "idx_bank_results", background: true }
        );
        console.log("✅ Result: idx_bank_results");

        // 8. Student + bank: for "already attempted" checks
        await Results.createIndex(
            { studentId: 1, bankId: 1 },
            { name: "idx_student_bank" }
        );
        console.log("✅ Result: idx_student_bank");

        // ── User Indexes ──────────────────────────────────────────────────────────
        const Users = db.collection("users");

        // 9. Email lookup (login)
        await Users.createIndex(
            { email: 1 },
            { name: "idx_email", unique: true, background: true }
        );
        console.log("✅ User: idx_email");

        // 10. Phone lookup (OTP login)
        await Users.createIndex(
            { phone: 1 },
            { name: "idx_phone", sparse: true, background: true }
        );
        console.log("✅ User: idx_phone");

        console.log("\n🎉 All indexes created! Database optimized for 50,000+ users.");
        process.exit(0);

    } catch (err) {
        console.error("❌ Index Creation Error:", err.message);
        process.exit(1);
    }
};

createIndexes();
