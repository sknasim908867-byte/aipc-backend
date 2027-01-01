import mongoose from 'mongoose';

const flagRequestSchema = new mongoose.Schema(
    {
        reporterRole: {
            type: String,
            enum: ['student', 'teacher'],
            required: true,
        },
        reporterId: {
            type: String,
            required: true,
            trim: true,
        },
        reporterName: {
            type: String,
            default: '',
            trim: true,
            maxlength: 120,
        },
        reason: {
            type: String,
            enum: [
                'fake_review',
                'wrong_rating',
                'abusive_language',
                'spam',
                'not_a_student',
                'off_topic',
                'mistake_edit_failed',
                'other',
            ],
            default: 'fake_review',
        },
        details: {
            type: String,
            default: '',
            trim: true,
            maxlength: 600,
        },
        createdAt: {
            type: Date,
            default: Date.now,
        },
    },
    { _id: false }
);

const creatorReviewSchema = new mongoose.Schema(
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
        userId: {
            type: String,
            ref: 'User',
            required: true,
            index: true,
        },
        reviewerName: {
            type: String,
            default: 'Student',
            trim: true,
            maxlength: 120,
        },
        reviewerPhoto: {
            type: String,
            default: '',
            trim: true,
        },
        targetType: {
            type: String,
            enum: ['creator', 'exam', 'playlist', 'class', 'material'],
            default: 'creator',
            index: true,
        },
        targetId: {
            type: mongoose.Schema.Types.ObjectId,
            default: null,
        },
        targetTitle: {
            type: String,
            default: '',
            trim: true,
            maxlength: 180,
        },
        rating: {
            type: Number,
            required: true,
            min: 1,
            max: 5,
            validate: {
                validator: (v) => Number.isInteger(v) && v >= 1 && v <= 5,
                message: 'Rating must be an integer between 1 and 5',
            },
        },
        comment: {
            type: String,
            default: '',
            trim: true,
            maxlength: 1200,
        },
        isVerifiedMember: {
            type: Boolean,
            default: false,
        },
        isVerifiedBuyer: {
            type: Boolean,
            default: false,
        },
        editCount: {
            type: Number,
            default: 0,
            min: 0,
        },
        editedAt: {
            type: Date,
            default: null,
        },
        teacherReply: {
            text: { type: String, default: '', trim: true, maxlength: 800 },
            repliedAt: { type: Date, default: null },
            repliedBy: { type: String, default: '', trim: true },
        },
        status: {
            type: String,
            enum: ['visible', 'flagged', 'hidden'],
            default: 'visible',
            index: true,
        },
        flagRequests: {
            type: [flagRequestSchema],
            default: [],
        },
        adminNote: {
            type: String,
            default: '',
            trim: true,
            maxlength: 600,
        },
        moderatedBy: {
            type: String,
            default: '',
            trim: true,
        },
        moderatedAt: {
            type: Date,
            default: null,
        },
    },
    { timestamps: true }
);

creatorReviewSchema.index(
    { userId: 1, creatorId: 1, targetType: 1, targetId: 1 },
    { unique: true, name: 'uniq_user_creator_target_review' }
);
creatorReviewSchema.index({ creatorId: 1, status: 1, createdAt: -1 });
creatorReviewSchema.index({ status: 1, updatedAt: -1 });
creatorReviewSchema.index({ creatorId: 1, targetType: 1, rating: 1 });

const CreatorReview =
    mongoose.models.CreatorReview || mongoose.model('CreatorReview', creatorReviewSchema);

export default CreatorReview;
