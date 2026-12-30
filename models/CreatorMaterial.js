import mongoose from 'mongoose';

/**
 * Teacher Study Material / PDF Notes (Gzip-compressed & stored in Cloudflare R2).
 *
 * Anti-piracy & clean MongoDB:
 *  • Actual file bytes are gzip-compressed and stored ONLY in R2 (`r2Key`, `select: false`).
 *  • Served strictly through authenticated backend stream with inline disposition,
 *    no-store cache, FLAG_SECURE screen block & diagonal student watermark.
 */
const creatorMaterialSchema = new mongoose.Schema(
    {
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        creatorCode: { type: String, required: true, uppercase: true, trim: true, index: true },

        title: { type: String, required: true, trim: true, minlength: 3, maxlength: 180 },
        description: { type: String, default: '', trim: true, maxlength: 2000 },
        previewSummary: { type: String, default: '', trim: true, maxlength: 800 },

        // Rich academic metadata so students immediately understand what's inside
        examTag: { type: String, default: 'General', trim: true, maxlength: 80 },
        subject: { type: String, default: 'General', trim: true, maxlength: 80 },
        topic: { type: String, default: '', trim: true, maxlength: 120 },
        chapter: { type: String, default: '', trim: true, maxlength: 120 },
        language: { type: String, default: 'Bengali', trim: true, maxlength: 40 },
        targetBatch: { type: String, default: '', trim: true, maxlength: 100 },
        materialType: {
            type: String,
            enum: ['notes', 'pdf', 'pyq', 'formula_sheet', 'mind_map', 'practice_set'],
            default: 'notes',
        },
        tags: { type: [String], default: [] },
        pageCount: { type: Number, default: 0, min: 0 },

        // Private R2 gzip pointer (never leaked directly to students)
        r2Key: { type: String, required: true, select: false },
        originalFileName: { type: String, default: 'notes.pdf', trim: true, maxlength: 180 },
        mimeType: { type: String, default: 'application/pdf', trim: true },
        originalBytes: { type: Number, default: 0, min: 0 },
        compressedBytes: { type: Number, default: 0, min: 0 },
        compressionRatioPct: { type: Number, default: 0, min: 0, max: 100 },

        // Free vs Paid
        isFree: { type: Boolean, default: true, index: true },
        priceInr: { type: Number, default: 0, min: 0, max: 50000 },

        status: {
            type: String,
            enum: ['published', 'archived'],
            default: 'published',
            index: true,
        },
        enrolledCount: { type: Number, default: 0, min: 0 },
        viewCount: { type: Number, default: 0, min: 0 },
    },
    { timestamps: true }
);

creatorMaterialSchema.index({ creatorId: 1, status: 1, createdAt: -1 });
creatorMaterialSchema.index({ creatorCode: 1, status: 1, createdAt: -1 });
creatorMaterialSchema.index({ creatorId: 1, isFree: 1, status: 1 });

export default mongoose.models.CreatorMaterial ||
    mongoose.model('CreatorMaterial', creatorMaterialSchema);
