/**
 * Per-device one-time reward ledger — prevents multi-account farming on the same phone.
 */
import mongoose from 'mongoose';

const deviceRewardClaimSchema = new mongoose.Schema(
    {
        deviceId: {
            type: String,
            required: true,
            trim: true,
            maxlength: 128,
            index: true,
        },
        rewardType: {
            type: String,
            required: true,
            enum: ['REFERRAL_NEW_USER', 'REFERRAL_REFERRER', 'WELCOME_SIGNUP'],
            index: true,
        },
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        meta: {
            type: mongoose.Schema.Types.Mixed,
            default: null,
        },
        claimedAt: {
            type: Date,
            default: Date.now,
        },
    },
    { timestamps: false }
);

deviceRewardClaimSchema.index({ deviceId: 1, rewardType: 1 }, { unique: true });

export default mongoose.models.DeviceRewardClaim
    || mongoose.model('DeviceRewardClaim', deviceRewardClaimSchema);
