/**
 * ======================================================================================
 * 💳 BANK PURCHASE — SILVER / GOLD UNLOCK LEDGER
 * ======================================================================================
 * Atomic unlock payments (5 Silver or 0.05 Gold) for paid question banks.
 * Isolated from marketplace full-price purchases (see MarketplaceBankPurchase).
 * ======================================================================================
 */

import mongoose from "mongoose";

const bankPurchaseSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
    },
    bankId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'QuestionBank',
        required: true,
    },
    currencyUsed: {
        type: String,
        enum: ['SILVER', 'GOLD'],
        required: true,
    },
    amount: {
        type: Number,
        required: true,
    },
    timestamp: {
        type: Date,
        default: Date.now,
    },
}, {
    collection: 'bank_currency_unlocks',
});

bankPurchaseSchema.index({ userId: 1, bankId: 1 }, { unique: true });

const BankPurchase =
    mongoose.models.BankPurchase ||
    mongoose.model('BankPurchase', bankPurchaseSchema);

export default BankPurchase;
