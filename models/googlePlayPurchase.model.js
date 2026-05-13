import mongoose from 'mongoose';

/**
 * Tracks consumed Google Play purchase tokens so gold is never credited twice.
 */
const googlePlayPurchaseSchema = new mongoose.Schema(
    {
        purchaseToken: { type: String, required: true, unique: true, index: true },
        userId:        { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
        productId:     { type: String, required: true },
        coins:         { type: Number, required: true },
        packageName:   { type: String, required: true },
        orderId:       { type: String, default: '' },
    },
    { timestamps: true },
);

export default mongoose.models.GooglePlayPurchase
    || mongoose.model('GooglePlayPurchase', googlePlayPurchaseSchema);
