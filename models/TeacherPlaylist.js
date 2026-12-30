import mongoose from 'mongoose';

/**
 * Secret / No-Copy Teacher Video Playlist (Free or Paid).
 *
 * Anti-piracy & YouTube protection:
 *  • Unlisted/shared YouTube URLs and video IDs are stored with `select: false`
 *    so student list/detail APIs NEVER leak raw YouTube links.
 *  • Enrolled students play videos strictly through the protected in-app player
 *    with `FLAG_SECURE`, watermark overlay, and disabled share/copy controls.
 */
const playlistLessonSchema = new mongoose.Schema(
    {
        title: { type: String, required: true, trim: true, minlength: 2, maxlength: 180 },
        description: { type: String, default: '', trim: true, maxlength: 1500 },
        youtubeUrl: { type: String, required: true, trim: true, select: false },
        youtubeVideoId: { type: String, required: true, trim: true, select: false },
        thumbnailUrl: { type: String, default: '', trim: true },
        durationLabel: { type: String, default: '', trim: true, maxlength: 40 },
        isPreviewFree: { type: Boolean, default: false },
        sortOrder: { type: Number, default: 0 },
        viewsCount: { type: Number, default: 0, min: 0 },
    },
    { _id: true, timestamps: true }
);

const teacherPlaylistSchema = new mongoose.Schema(
    {
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        creatorCode: { type: String, required: true, uppercase: true, trim: true, index: true },

        title: { type: String, required: true, trim: true, minlength: 3, maxlength: 180 },
        description: { type: String, default: '', trim: true, maxlength: 2500 },
        thumbnailUrl: { type: String, default: '', trim: true },

        examTag: { type: String, default: 'General', trim: true, maxlength: 80 },
        subject: { type: String, default: 'General', trim: true, maxlength: 80 },
        language: { type: String, default: 'Bengali', trim: true, maxlength: 40 },
        targetBatch: { type: String, default: '', trim: true, maxlength: 100 },

        isFree: { type: Boolean, default: true, index: true },
        priceInr: { type: Number, default: 0, min: 0, max: 50000 },
        allowDoubts: { type: Boolean, default: true },
        noCopyProtected: { type: Boolean, default: true },

        lessons: { type: [playlistLessonSchema], default: [] },
        lessonsCount: { type: Number, default: 0, min: 0 },

        status: {
            type: String,
            enum: ['draft', 'published', 'archived'],
            default: 'published',
            index: true,
        },
        enrolledCount: { type: Number, default: 0, min: 0 },
        viewsCount: { type: Number, default: 0, min: 0 },
        doubtCount: { type: Number, default: 0, min: 0 },
    },
    { timestamps: true }
);

teacherPlaylistSchema.pre('save', function (next) {
    const list = Array.isArray(this.lessons) ? this.lessons : [];
    this.lessonsCount = list.length;
    if (!this.thumbnailUrl && list.length > 0 && list[0]?.thumbnailUrl) {
        this.thumbnailUrl = list[0].thumbnailUrl;
    }
    next();
});

teacherPlaylistSchema.index({ creatorId: 1, status: 1, createdAt: -1 });
teacherPlaylistSchema.index({ creatorCode: 1, status: 1, createdAt: -1 });
teacherPlaylistSchema.index({ creatorId: 1, isFree: 1, status: 1 });
teacherPlaylistSchema.index({ status: 1, isFree: 1, priceInr: 1, enrolledCount: -1, createdAt: -1 });

export default mongoose.models.TeacherPlaylist ||
    mongoose.model('TeacherPlaylist', teacherPlaylistSchema);
