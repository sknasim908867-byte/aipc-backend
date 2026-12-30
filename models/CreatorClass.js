import mongoose from 'mongoose';

/**
 * Special Online / Private Class hosted by a Verified Teacher.
 *
 * Anti-piracy & YouTube/Google policy:
 *  • Raw YouTube URL / Video ID are stored with `select: false` so list APIs
 *    never leak unlisted links to non-enrolled users.
 *  • Embedded via official `youtube-nocookie.com` / `react-native-youtube-iframe`
 *    (preserves YouTube attribution & policies; disables in-app share/copy + FLAG_SECURE).
 */
const creatorClassSchema = new mongoose.Schema(
    {
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        creatorCode: { type: String, required: true, uppercase: true, trim: true, index: true },

        title: { type: String, required: true, trim: true, minlength: 3, maxlength: 180 },
        description: { type: String, default: '', trim: true, maxlength: 2000 },

        // Protected unlisted/live YouTube link (only returned to authorized enrolled students!)
        youtubeUrl: { type: String, required: true, trim: true, select: false },
        youtubeVideoId: { type: String, required: true, trim: true, select: false },
        thumbnailUrl: { type: String, default: '', trim: true },

        // Rich academic metadata so students immediately know what & which exam
        examTag: { type: String, default: 'General', trim: true, maxlength: 80 },
        subject: { type: String, default: 'General', trim: true, maxlength: 80 },
        topic: { type: String, default: '', trim: true, maxlength: 120 },
        language: { type: String, default: 'Bengali', trim: true, maxlength: 40 },
        targetBatch: { type: String, default: '', trim: true, maxlength: 100 },
        durationLabel: { type: String, default: '', trim: true, maxlength: 40 },

        isLiveClass: { type: Boolean, default: false },
        scheduledAt: { type: Date, default: null },
        allowDoubts: { type: Boolean, default: true },

        // Free vs Paid
        isFree: { type: Boolean, default: true, index: true },
        priceInr: { type: Number, default: 0, min: 0, max: 50000 },

        status: {
            type: String,
            enum: ['draft', 'published', 'archived'],
            default: 'published',
            index: true,
        },
        enrolledCount: { type: Number, default: 0, min: 0 },
        doubtCount: { type: Number, default: 0, min: 0 },
        viewsCount: { type: Number, default: 0, min: 0 },
    },
    { timestamps: true }
);

creatorClassSchema.index({ creatorId: 1, status: 1, createdAt: -1 });
creatorClassSchema.index({ creatorCode: 1, status: 1, createdAt: -1 });
creatorClassSchema.index({ creatorId: 1, isFree: 1, status: 1 });
creatorClassSchema.index({ status: 1, isFree: 1, priceInr: 1, enrolledCount: -1, createdAt: -1 });

export default mongoose.models.CreatorClass || mongoose.model('CreatorClass', creatorClassSchema);
