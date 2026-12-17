import mongoose from 'mongoose';

/**
 * Finalized daily Quiz Ladder ranks (Current Affairs / Daily GK).
 * Live ranks use Redis ZSET; rows here are written at IST midnight finalize.
 */
const kbcDailyRankSchema = new mongoose.Schema(
    {
        istYmd: { type: String, required: true, maxlength: 10, index: true },
        mode: { type: String, enum: ['ca', 'gk'], required: true, index: true },
        category: { type: String, default: 'gk', maxlength: 64, index: true },
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        rank: { type: Number, required: true, min: 1 },
        pointsWon: { type: Number, required: true, default: 0 },
        questionReached: { type: Number, default: 15 },
        gameSessionId: { type: String, maxlength: 128, default: '' },
    },
    { timestamps: true }
);

kbcDailyRankSchema.index({ istYmd: 1, mode: 1, category: 1, rank: 1 });
kbcDailyRankSchema.index(
    { istYmd: 1, mode: 1, category: 1, userId: 1 },
    { unique: true }
);

const KbcDailyRank = mongoose.model('KbcDailyRank', kbcDailyRankSchema);
export default KbcDailyRank;
