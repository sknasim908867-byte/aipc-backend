import mongoose from 'mongoose';

const assetSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 256 },
        type: { type: String, required: true, enum: ['gift', 'branding'], index: true },
        zipUrl: { type: String, required: true },
    },
    { timestamps: { createdAt: true, updatedAt: false } }
);

assetSchema.index({ createdAt: -1 });

export default mongoose.models.Asset || mongoose.model('Asset', assetSchema);
