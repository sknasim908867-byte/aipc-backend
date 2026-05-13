/**
 * ======================================================================================
 * 📥 BANK IMPORT MODEL
 * ======================================================================================
 * Tracks which user imported which bank from which feed post.
 * Unique index ensures one import per user per bank (no duplicates).
 * TTL: 1 year to keep DB lean on free tier.
 * ======================================================================================
 */

import mongoose from "mongoose";

const bankImportSchema = new mongoose.Schema({
    // The QuestionBank that was imported
    bankId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'QuestionBank',
        required: true,
        index: true
    },

    // The feed Post (bank_share or bank_repost) the import came from
    postId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Post',
        default: null
    },

    // Who imported the bank
    importedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },

    // Who originally shared the bank to the feed
    importedFrom: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },

    // Denormalized bank title for quick display in notifications
    bankTitle: {
        type: String,
        default: ''
    }

}, {
    timestamps: true
});

// ======================================================
// 📉 INDEXES
// ======================================================

// One import per user per bank — prevents duplicate imports
bankImportSchema.index({ bankId: 1, importedBy: 1 }, { unique: true });

// Auto-delete after 1 year
bankImportSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 3600 });

const BankImport = mongoose.models.BankImport || mongoose.model('BankImport', bankImportSchema);
export default BankImport;
