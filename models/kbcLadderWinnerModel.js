import mongoose from 'mongoose';

/**
 * Quiz Ladder (KBC-style) full clear — Q15 wins.
 * Shown in-app only after admin verificationStatus === 'verified'.
 */
const kbcLadderWinnerSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        /** Matches gameSessionId from POST /kbc/complete (one row per completed run). */
        gameSessionId: {
            type: String,
            required: true,
            unique: true,
            maxlength: 128,
        },
        pointsWon: { type: Number, required: true },
        category: { type: String, default: '', maxlength: 64 },
        bankId: { type: String, default: '', maxlength: 64 },
        questionReached: { type: Number, default: 15 },
        verificationStatus: {
            type: String,
            enum: ['pending', 'verified', 'rejected'],
            default: 'pending',
            index: true,
        },
        verifiedAt: { type: Date },
        verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        adminNote: { type: String, maxlength: 500 },
    },
    { timestamps: true }
);

kbcLadderWinnerSchema.index({ verificationStatus: 1, createdAt: -1 });

const KbcLadderWinner = mongoose.model('KbcLadderWinner', kbcLadderWinnerSchema);
export default KbcLadderWinner;
