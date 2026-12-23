import mongoose from 'mongoose';

const creatorMessageSchema = new mongoose.Schema(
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
        },
        orgName: {
            type: String,
            required: true,
            trim: true,
        },
        brandColor: {
            type: String,
            default: '#6366f1',
        },
        studentId: {
            type: String,
            required: true,
            index: true,
        },
        studentName: {
            type: String,
            default: 'Student',
            trim: true,
        },
        studentEmail: {
            type: String,
            default: '',
            trim: true,
        },
        senderRole: {
            type: String,
            enum: ['creator', 'student', 'automation'],
            default: 'creator',
        },
        subject: {
            type: String,
            default: '',
            trim: true,
            maxlength: 140,
        },
        body: {
            type: String,
            required: [true, 'Message body is required'],
            trim: true,
            maxlength: 2500,
        },
        type: {
            type: String,
            enum: ['direct', 'welcome', 'reminder', 'result', 'nudge', 'event'],
            default: 'direct',
        },
        examId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'CreatorExam',
            default: null,
        },
        pushSent: {
            type: Boolean,
            default: false,
        },
        readByStudentAt: {
            type: Date,
            default: null,
        },
        readByCreatorAt: {
            type: Date,
            default: null,
        },
        sentBy: {
            type: String,
            default: '',
            trim: true,
        },
    },
    { timestamps: true }
);

creatorMessageSchema.index({ creatorId: 1, studentId: 1, createdAt: -1 });
creatorMessageSchema.index({ studentId: 1, createdAt: -1 });
creatorMessageSchema.index({ creatorId: 1, readByCreatorAt: 1 });

const CreatorMessage =
    mongoose.models.CreatorMessage ||
    mongoose.model('CreatorMessage', creatorMessageSchema);

export default CreatorMessage;
