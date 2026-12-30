import mongoose from 'mongoose';

const creatorQuestionSchema = new mongoose.Schema(
    {
        questionText: {
            type: String,
            required: [true, 'Question text is required'],
            trim: true,
            maxlength: [4000, 'Question text too long'],
        },
        options: {
            type: [String],
            required: true,
            validate: {
                validator: (arr) => Array.isArray(arr) && arr.length >= 2 && arr.length <= 6,
                message: 'Each question must have between 2 and 6 options',
            },
        },
        correctIndex: {
            type: Number,
            required: true,
            min: 0,
            max: 5,
        },
        explanation: {
            type: String,
            default: '',
            trim: true,
            maxlength: [4000, 'Explanation too long'],
        },
        marks: {
            type: Number,
            min: 0,
        },
        negativeMarks: {
            type: Number,
            min: 0,
        },
        subject: {
            type: String,
            default: 'General',
            trim: true,
        },
        difficulty: {
            type: String,
            enum: ['Easy', 'Medium', 'Hard'],
            default: 'Medium',
        },
    },
    { _id: true }
);

const creatorExamSchema = new mongoose.Schema(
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
        title: {
            type: String,
            required: [true, 'Exam title is required'],
            trim: true,
            minlength: [3, 'Exam title must be at least 3 characters'],
            maxlength: [200, 'Exam title cannot exceed 200 characters'],
        },
        description: {
            type: String,
            default: '',
            trim: true,
            maxlength: [2000, 'Description cannot exceed 2000 characters'],
        },
        subject: {
            type: String,
            default: 'General',
            trim: true,
        },
        category: {
            type: String,
            default: 'General',
            trim: true,
        },
        batchName: {
            type: String,
            default: '',
            trim: true,
            maxlength: [100, 'Batch name cannot exceed 100 characters'],
        },
        classGrade: {
            type: String,
            default: '',
            trim: true,
            maxlength: [80, 'Class/Grade cannot exceed 80 characters'],
        },
        notifyOnLive: {
            type: Boolean,
            default: true,
        },
        source: {
            type: String,
            enum: ['manual', 'spreadsheet', 'ai'],
            default: 'manual',
        },
        durationMinutes: {
            type: Number,
            required: true,
            min: [1, 'Duration must be at least 1 minute'],
            max: [360, 'Duration cannot exceed 360 minutes'],
            default: 30,
        },
        positiveMarks: {
            type: Number,
            default: 4,
            min: 0.25,
        },
        negativeMarks: {
            type: Number,
            default: 1,
            min: 0,
        },
        totalMarks: {
            type: Number,
            default: 0,
        },
        totalQuestions: {
            type: Number,
            default: 0,
        },
        passPercentage: {
            type: Number,
            default: 33,
            min: 0,
            max: 100,
        },
        status: {
            type: String,
            enum: ['DRAFT', 'LIVE', 'ENDED'],
            default: 'DRAFT',
            index: true,
        },
        isLive: {
            type: Boolean,
            default: false,
        },
        scheduledAt: {
            type: Date,
            default: null,
        },
        endsAt: {
            type: Date,
            default: null,
        },
        reminderSentAt: {
            type: Date,
            default: null,
        },
        autoResultNotifiedAt: {
            type: Date,
            default: null,
        },
        shuffleQuestions: {
            type: Boolean,
            default: false,
        },
        isPaid: {
            type: Boolean,
            default: false,
            index: true,
        },
        priceInr: {
            type: Number,
            default: 0,
            min: 0,
            max: 50000,
        },
        enrolledCount: {
            type: Number,
            default: 0,
            min: 0,
        },
        showSolutions: {
            type: Boolean,
            default: true,
        },
        allowRetake: {
            type: Boolean,
            default: true,
        },
        questions: {
            type: [creatorQuestionSchema],
            default: [],
        },
        stats: {
            attemptsCount: { type: Number, default: 0 },
            highestScore: { type: Number, default: 0 },
            avgScore: { type: Number, default: 0 },
            avgAccuracy: { type: Number, default: 0 },
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

creatorExamSchema.index({ creatorId: 1, createdAt: -1 });
creatorExamSchema.index({ creatorCode: 1, status: 1, createdAt: -1 });

creatorExamSchema.pre('save', function (next) {
    const qs = Array.isArray(this.questions) ? this.questions : [];
    const defaultPos = Number(this.positiveMarks) || 4;
    this.totalQuestions = qs.length;
    this.totalMarks = qs.reduce((sum, q) => {
        const m = typeof q.marks === 'number' && !Number.isNaN(q.marks) ? q.marks : defaultPos;
        return sum + m;
    }, 0);
    this.isLive = this.status === 'LIVE';
    next();
});

const CreatorExam =
    mongoose.models.CreatorExam || mongoose.model('CreatorExam', creatorExamSchema);

export default CreatorExam;
