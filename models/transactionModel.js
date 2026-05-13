/**
 * ======================================================================================
 * 💸 WALLET TRANSACTION MODEL — Bank-Grade Standalone Ledger
 * ======================================================================================
 * Dedicated collection for full financial history (separate from the User document's
 * embedded 100-entry ring buffer). Supports:
 *  - 30-day raw history queries (GET /wallet/history)
 *  - 12-month aggregated statements (GET /wallet/monthly-statement)
 *  - Signed amounts: positive = credit (IN), negative = debit (OUT)
 * ======================================================================================
 */

import mongoose from 'mongoose';

const transactionSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },

        /**
         * Transaction category.
         * Credits: DAILY_CHECKIN, AD_REWARD, GOOGLE_PLAY_GOLD, EXAM_BONUS
         * Debits:  AI_MCQ_CHARGE, EXAM_UNLOCK, AD_FALLBACK_SPEND, FEATURE_UNLOCK
         */
        type: {
            type: String,
            required: true,
            trim: true,
            maxlength: 60,
        },

        /**
         * Signed amount — positive = money IN (credit), negative = money OUT (debit).
         * Example: +10 Silver for ad reward, -5 Silver for exam unlock.
         * The monthly-statement aggregation uses this sign convention.
         */
        amount: {
            type: Number,
            required: true,
        },

        unit: {
            type: String,
            enum: ['Gold', 'Silver'],
            required: true,
        },

        description: {
            type: String,
            maxlength: 200,
            default: '',
            trim: true,
        },

        source: {
            type: String,
            maxlength: 40,
            default: '',
        },

        productId: {
            type: String,
            maxlength: 120,
            default: '',
        },

        /** Flexible metadata: SSV transactionId, examResultId, etc. */
        meta: {
            type: mongoose.Schema.Types.Mixed,
            default: null,
        },

        createdAt: {
            type: Date,
            default: Date.now,
        },
    },
    {
        collection: 'wallet_transactions',
        timestamps: false,
    }
);

// ── Indexes ───────────────────────────────────────────────────────────────────

/** Per-user history (newest-first) — used by GET /wallet/history */
transactionSchema.index({ userId: 1, createdAt: -1 });

/** Per-user ascending — used by monthly aggregation pipeline */
transactionSchema.index({ userId: 1, createdAt: 1 });

export default mongoose.model('WalletTransaction', transactionSchema);
