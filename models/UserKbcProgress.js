import mongoose from 'mongoose';

/**
 * Per-user progress for Quiz Ladder / KBC: IDs of questions already shown
 * (fingerprints from R2 bank or synthetic AI ids). Keeps Mongo lean via slice on update.
 */
const userKbcProgressSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        bankId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'QuestionBank',
            required: true,
            index: true,
        },
        seenQuestionIds: {
            type: [String],
            default: [],
            validate: {
                validator: (v) => !v || v.length <= 5000,
                message: 'seenQuestionIds cap',
            },
        },
    },
    { timestamps: true }
);

userKbcProgressSchema.index({ userId: 1, bankId: 1 }, { unique: true });

const UserKbcProgress =
    mongoose.models.UserKbcProgress || mongoose.model('UserKbcProgress', userKbcProgressSchema);

export default UserKbcProgress;
