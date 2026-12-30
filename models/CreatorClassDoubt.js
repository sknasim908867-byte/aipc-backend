import mongoose from 'mongoose';

/**
 * In-app Doubt & Comment Thread for Teacher Special Classes.
 * Students ask doubts inside the secure class screen; teachers reply from portal.
 */
const creatorClassDoubtSchema = new mongoose.Schema(
    {
        classId: { type: mongoose.Schema.Types.ObjectId, ref: 'CreatorClass', default: null, index: true },
        playlistId: { type: mongoose.Schema.Types.ObjectId, ref: 'TeacherPlaylist', default: null, index: true },
        lessonId: { type: mongoose.Schema.Types.ObjectId, default: null },
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        userId: { type: String, default: '', index: true },
        authorName: { type: String, required: true, trim: true, maxlength: 100 },
        authorRole: { type: String, enum: ['student', 'teacher', 'admin'], default: 'student' },
        message: { type: String, required: true, trim: true, minlength: 2, maxlength: 1000 },
        parentId: { type: mongoose.Schema.Types.ObjectId, ref: 'CreatorClassDoubt', default: null, index: true },
        isPinned: { type: Boolean, default: false },
        isResolved: { type: Boolean, default: false },
        isHidden: { type: Boolean, default: false },
    },
    { timestamps: true }
);

creatorClassDoubtSchema.index({ classId: 1, isHidden: 1, createdAt: -1 });
creatorClassDoubtSchema.index({ playlistId: 1, isHidden: 1, createdAt: -1 });

export default mongoose.models.CreatorClassDoubt ||
    mongoose.model('CreatorClassDoubt', creatorClassDoubtSchema);
