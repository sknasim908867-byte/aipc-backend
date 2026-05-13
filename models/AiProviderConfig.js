import mongoose from 'mongoose';

const aiProviderConfigSchema = new mongoose.Schema(
    {
        providerName: {
            type: String,
            required: true,
            trim: true,
        },
        order: {
            type: Number,
            required: true,
        },
        isActive: {
            type: Boolean,
            default: true,
        },
        errorCount: {
            type: Number,
            default: 0,
        },
        reportCount: {
            type: Number,
            default: 0,
        },
    },
    { timestamps: true }
);

aiProviderConfigSchema.index({ order: 1 });
aiProviderConfigSchema.index({ providerName: 1 }, { unique: true });

export default mongoose.models.AiProviderConfig ||
    mongoose.model('AiProviderConfig', aiProviderConfigSchema);
