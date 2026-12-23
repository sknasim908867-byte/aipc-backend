import mongoose from 'mongoose';

const answerBreakdownSchema = new mongoose.Schema(
    {
        questionId: { type: String },
        questionIndex: { type: Number, required: true },
        questionText: { type: String, default: '' },
        options: { type: [String], default: [] },
        selectedIndex: { type: Number, default: -1 },
        correctIndex: { type: Number, required: true },
        isCorrect: { type: Boolean, default: false },
        isSkipped: { type: Boolean, default: false },
        marksAwarded: { type: Number, default: 0 },
        explanation: { type: String, default: '' },
        timeTakenSec: { type: Number, default: 0 },
        subject: { type: String, default: 'General' },
    },
    { _id: false }
);

const subjectBreakdownSchema = new mongoose.Schema(
    {
        subject: { type: String, default: 'General' },
        total: { type: Number, default: 0 },
        correct: { type: Number, default: 0 },
        wrong: { type: Number, default: 0 },
        skipped: { type: Number, default: 0 },
        accuracy: { type: Number, default: 0 },
        score: { type: Number, default: 0 },
    },
    { _id: false }
);

const creatorExamResultSchema = new mongoose.Schema(
    {
        examId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'CreatorExam',
            required: true,
            index: true,
        },
        creatorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Creator',
            required: true,
            index: true,
        },
        creatorCode: {
            type: String,
            uppercase: true,
            trim: true,
            index: true,
        },
        creatorBranding: {
            creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', default: null },
            creatorCode: { type: String, default: '' },
            channelName: { type: String, default: '' },
            creatorName: { type: String, default: '' },
            avatarUrl: { type: String, default: '' },
            orgType: { type: String, default: 'educator' },
            tagline: { type: String, default: '' },
            brandColor: { type: String, default: '#0F62FE' },
            isVerified: { type: Boolean, default: false },
        },
        examTitle: {
            type: String,
            default: '',
        },
        studentId: {
            type: String,
            ref: 'User',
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
        studentPhotoUrl: {
            type: String,
            default: '',
        },
        attemptNumber: {
            type: Number,
            default: 1,
        },
        score: {
            type: Number,
            required: true,
            default: 0,
        },
        totalMarks: {
            type: Number,
            required: true,
            default: 0,
        },
        positiveMarks: {
            type: Number,
            default: 0,
        },
        negativeMarks: {
            type: Number,
            default: 0,
        },
        percentage: {
            type: Number,
            default: 0,
        },
        accuracy: {
            type: Number,
            default: 0,
        },
        passed: {
            type: Boolean,
            default: false,
        },
        correctCount: {
            type: Number,
            default: 0,
        },
        wrongCount: {
            type: Number,
            default: 0,
        },
        skippedCount: {
            type: Number,
            default: 0,
        },
        totalQuestions: {
            type: Number,
            default: 0,
        },
        timeTakenSeconds: {
            type: Number,
            default: 0,
        },
        rank: {
            type: Number,
            default: 1,
        },
        totalParticipants: {
            type: Number,
            default: 1,
        },
        percentile: {
            type: Number,
            default: 100,
        },
        answers: {
            type: [answerBreakdownSchema],
            default: [],
        },
        analytics: {
            subjectBreakdown: { type: [subjectBreakdownSchema], default: [] },
            avgTimePerQuestion: { type: Number, default: 0 },
            strongSubjects: { type: [String], default: [] },
            weakSubjects: { type: [String], default: [] },
        },
        integrity: {
            status: { type: String, enum: ['VERIFIED', 'SUSPICIOUS', 'FLAGGED', 'AUTO_SUBMITTED'], default: 'VERIFIED' },
            violations: { type: Number, default: 0 },
            tabSwitches: { type: Number, default: 0 },
            fullscreenExits: { type: Number, default: 0 },
            autoSubmitted: { type: Boolean, default: false },
            lastReason: { type: String, default: '' },
        },
        submittedAt: {
            type: Date,
            default: Date.now,
            index: true,
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

creatorExamResultSchema.index({ examId: 1, score: -1, timeTakenSeconds: 1, submittedAt: 1 });
creatorExamResultSchema.index({ studentId: 1, examId: 1, submittedAt: -1 });
creatorExamResultSchema.index({ creatorId: 1, submittedAt: -1 });

const CreatorExamResult =
    mongoose.models.CreatorExamResult ||
    mongoose.model('CreatorExamResult', creatorExamResultSchema);

export default CreatorExamResult;
