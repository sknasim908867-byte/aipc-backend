/**
 * ========================================================================================================
 * 🧠 AI TUTOR — EXPLANATION CACHE MODEL
 * ========================================================================================================
 * Stores AI-generated explanations keyed by questionId.
 * On cache hit, zero AI API cost — instant response from MongoDB.
 * ========================================================================================================
 */

import mongoose from 'mongoose';

const explanationSchema = new mongoose.Schema(
    {
        questionId: {
            type: String,
            required: true,
            unique: true,
            index: true,
            trim: true,
        },
        explanationText: {
            type: String,
            required: true,
        },
        generatedBy: {
            type: String,
            trim: true,
        },
    },
    {
        timestamps: true,
    }
);

const Explanation = mongoose.model('Explanation', explanationSchema);

export default Explanation;
