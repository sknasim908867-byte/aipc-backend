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

async function safeIndex(collection, spec, options, label) {
    try {
        await collection.createIndex(spec, options);
        console.log(`✅ ${label}`);
    } catch (err) {
        console.warn(`⚠️ ${label}: ${err.message}`);
    }
}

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
        await safeIndex(
            QB,
            { createdBy: 1, isActive: 1, createdAt: -1 },
            { name: "idx_owner_active_date", background: true },
            "QuestionBank: idx_owner_active_date",
        );

        await safeIndex(
            QB,
            { isPublished: 1, createdAt: -1 },
            { name: "idx_published_date", background: true },
            "QuestionBank: idx_published_date",
        );

        await safeIndex(
            QB,
            { slug: 1 },
            { name: "idx_slug", unique: true, background: true },
            "QuestionBank: idx_slug",
        );

        await safeIndex(
            QB,
            { title: "text", subject: "text", tags: "text" },
            { name: "idx_text_search", background: true },
            "QuestionBank: idx_text_search",
        );

        await safeIndex(
            QB,
            { subject: 1, isActive: 1 },
            { name: "idx_subject_active", background: true },
            "QuestionBank: idx_subject_active",
        );

        // ── Result Indexes ────────────────────────────────────────────────────────
        const Results = db.collection("results");

        // 6. Student result lookup (most frequent)
        await safeIndex(
            Results,
            { studentId: 1, createdAt: -1 },
            { name: "idx_student_results", background: true },
            "Result: idx_student_results",
        );

        await safeIndex(
            Results,
            { bankId: 1, createdAt: -1 },
            { name: "idx_bank_results", background: true },
            "Result: idx_bank_results",
        );

        await safeIndex(
            Results,
            { studentId: 1, bankId: 1 },
            { name: "idx_student_bank" },
            "Result: idx_student_bank",
        );

        // ── User Indexes ──────────────────────────────────────────────────────────
        const Users = db.collection("users");

        // 9. Email lookup (login)
        await safeIndex(
            Users,
            { email: 1 },
            { name: "idx_email", unique: true, background: true },
            "User: idx_email",
        );

        await safeIndex(
            Users,
            { phone: 1 },
            { name: "idx_phone", sparse: true, background: true },
            "User: idx_phone",
        );

        await safeIndex(
            Users,
            {
                "privacy.nearbyVisible": 1,
                lastActive: -1,
                "deviceFingerprint.gpsLat": 1,
                "deviceFingerprint.gpsLng": 1,
            },
            { name: "idx_nearby_map", background: true },
            "User: idx_nearby_map",
        );

        await safeIndex(
            Users,
            { locationGeo: "2dsphere" },
            { name: "idx_location_geo_2dsphere", sparse: true, background: true },
            "User: idx_location_geo_2dsphere",
        );

        // ── PYQ + Semantic Index (real-exam RAG + dedup at scale) ───────────────
        const PyqItems = db.collection("pyqitems");
        await safeIndex(
            PyqItems,
            { examKey: 1, year: -1 },
            { name: "idx_pyq_exam_year", background: true },
            "PyqItem: idx_pyq_exam_year",
        );
        console.log("ℹ️  PyqItem Atlas Vector Search: create index on `embedding` (768-dim) filtered by examKey");
        console.log("   Set VECTOR_SEARCH_ENABLED=true and ATLAS_PYQ_VECTOR_INDEX=pyq_vector_index");

        const SemanticIndexes = db.collection("semanticindexes");
        await safeIndex(
            SemanticIndexes,
            { examKey: 1, refType: 1 },
            { name: "idx_semantic_exam_type", background: true },
            "SemanticIndex: idx_semantic_exam_type",
        );
        await safeIndex(
            SemanticIndexes,
            { userId: 1, refType: 1, textHash: 1 },
            { name: "idx_semantic_user_hash", background: true },
            "SemanticIndex: idx_semantic_user_hash",
        );
        console.log("ℹ️  SemanticIndex Atlas Vector Search: index `embedding` for hybrid bank search at scale");

        console.log("\n🎉 All indexes created! Database optimized for 50,000+ users.");
        process.exit(0);

    } catch (err) {
        console.error("❌ Index Creation Error:", err.message);
        process.exit(1);
    }
};

createIndexes();
