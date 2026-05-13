/**
 * ======================================================================================
 * 💳 MARKETPLACE BANK PURCHASE (legacy collection: bankpurchases)
 * ======================================================================================
 * Tracks full gold-coin purchases of paid question banks (seller share, platform fee).
 * Unique index: one marketplace purchase per buyer per bank.
 * Collection name is pinned so renaming the model does not migrate data.
 * ======================================================================================
 */

import mongoose from "mongoose";

const marketplaceBankPurchaseSchema = new mongoose.Schema({
    bankId:         { type: mongoose.Schema.Types.ObjectId, ref: 'QuestionBank', required: true, index: true },
    postId:         { type: mongoose.Schema.Types.ObjectId, ref: 'Post', default: null },
    buyerId:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    sellerId:       { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    goldPaid:       { type: Number, required: true, min: 0 },
    silverPaid:     { type: Number, default: 0, min: 0 },
    sellerEarning:  { type: Number, required: true, min: 0 },
    platformFee:    { type: Number, required: true, min: 0 },
    bankTitle:      { type: String, default: '' },
    hasPurchased:   { type: Boolean, default: true }
}, {
    timestamps: true,
    collection: 'bankpurchases',
});

marketplaceBankPurchaseSchema.index({ bankId: 1, buyerId: 1 }, { unique: true });
marketplaceBankPurchaseSchema.index({ createdAt: 1 }, { expireAfterSeconds: 2 * 365 * 24 * 3600 });

const MarketplaceBankPurchase =
    mongoose.models.MarketplaceBankPurchase ||
    mongoose.model('MarketplaceBankPurchase', marketplaceBankPurchaseSchema);

export default MarketplaceBankPurchase;
