import mongoose from 'mongoose';

const creatorBonusAuditSchema = new mongoose.Schema(
    {
        creatorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Creator',
            required: true,
            index: true,
        },
        creatorCode: {
            type: String,
            default: '',
            uppercase: true,
            trim: true,
        },
        action: {
            type: String,
            enum: ['grant', 'revoke', 'pause', 'resume', 'milestone_auto'],
            required: true,
            index: true,
        },
        amountPaise: {
            type: Number,
            default: 0,
        },
        amountInr: {
            type: Number,
            default: 0,
        },
        balanceBeforePaise: {
            type: Number,
            default: 0,
        },
        balanceAfterPaise: {
            type: Number,
            default: 0,
        },
        tierId: {
            type: String,
            default: '',
            trim: true,
        },
        reason: {
            type: String,
            default: '',
            trim: true,
            maxlength: 500,
        },
        performedBy: {
            type: String,
            default: 'system',
            trim: true,
        },
    },
    { timestamps: true }
);

creatorBonusAuditSchema.index({ creatorId: 1, createdAt: -1 });
creatorBonusAuditSchema.index({ action: 1, createdAt: -1 });

const CreatorBonusAudit =
    mongoose.models.CreatorBonusAudit ||
    mongoose.model('CreatorBonusAudit', creatorBonusAuditSchema);

export default CreatorBonusAudit;
