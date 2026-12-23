import mongoose from 'mongoose';

const creatorAnnouncementSchema = new mongoose.Schema(
    {
        creatorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Creator',
            required: true,
            index: true,
        },
        creatorCode: {
            type: String,
            required: true,
            uppercase: true,
            trim: true,
            index: true,
        },
        orgName: {
            type: String,
            required: true,
            trim: true,
        },
        orgType: {
            type: String,
            default: 'coaching',
        },
        brandColor: {
            type: String,
            default: '#6366f1',
        },
        avatarUrl: {
            type: String,
            default: '',
        },
        title: {
            type: String,
            required: [true, 'Title is required'],
            trim: true,
            maxlength: [160, 'Title cannot exceed 160 characters'],
        },
        message: {
            type: String,
            required: [true, 'Message is required'],
            trim: true,
            maxlength: [2000, 'Message cannot exceed 2000 characters'],
        },
        type: {
            type: String,
            enum: ['announcement', 'exam_live', 'schedule', 'result', 'reminder', 'message', 'event'],
            default: 'announcement',
        },
        audience: {
            type: String,
            enum: ['all', 'batch', 'active', 'inactive', 'toppers', 'low_scorers'],
            default: 'all',
        },
        targetBatch: {
            type: String,
            default: '',
            trim: true,
        },
        examId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'CreatorExam',
            default: null,
        },
        eventId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'CreatorEvent',
            default: null,
        },
        status: {
            type: String,
            enum: ['sent', 'scheduled'],
            default: 'sent',
            index: true,
        },
        scheduledFor: {
            type: Date,
            default: null,
            index: true,
        },
        sentAt: {
            type: Date,
            default: Date.now,
        },
        sendPush: {
            type: Boolean,
            default: true,
        },
        recipientsCount: {
            type: Number,
            default: 0,
        },
        pushSentCount: {
            type: Number,
            default: 0,
        },
        pushFailedCount: {
            type: Number,
            default: 0,
        },
        readByStudentIds: {
            type: [String],
            default: [],
        },
        sentBy: {
            type: String,
            default: '',
            trim: true,
        },
    },
    { timestamps: true }
);

creatorAnnouncementSchema.index({ creatorId: 1, createdAt: -1 });
creatorAnnouncementSchema.index({ creatorCode: 1, createdAt: -1 });
creatorAnnouncementSchema.index({ status: 1, scheduledFor: 1 });

const CreatorAnnouncement =
    mongoose.models.CreatorAnnouncement ||
    mongoose.model('CreatorAnnouncement', creatorAnnouncementSchema);

export default CreatorAnnouncement;
