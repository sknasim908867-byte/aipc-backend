/**
 * Tracks referrer payouts per referee — one 20 Gold reward per successful referral pair.
 */
import mongoose from 'mongoose';

const referralPayoutSchema = new mongoose.Schema(
    {
        referrerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        refereeId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        goldAmount: {
            type: Number,
            required: true,
            min: 0,
        },
        paidAt: {
            type: Date,
            default: Date.now,
        },
    },
    { timestamps: false }
);

referralPayoutSchema.index({ referrerId: 1, refereeId: 1 }, { unique: true });

export default mongoose.models.ReferralPayout
    || mongoose.model('ReferralPayout', referralPayoutSchema);
