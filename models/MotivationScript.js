/**
 * MotivationScript — AI-generated (and seed) motivational opener strings.
 *
 * Each document = one opener line for a specific (situation, language, persona) combo.
 * The static seed bank in motivationBank.js provides the baseline.
 * The motivationGenerator service expands this collection using the AI waterfall.
 *
 * Index: { situation, language, persona, approved } — supports the hot-path
 *        random-pick query used by getEnrichedOpener().
 */
import mongoose from 'mongoose';

export const MOTIVATION_SITUATIONS = [
    'wrong', 'skipped', 'doubt_session',
    'night_owl', 'morning_warrior',
    'comeback', 'streak_broken', 'new_session',
];

export const MOTIVATION_PERSONAS = [
    'DIDI_WARM', 'BESTIE_CHEER', 'MAM_FIRM', 'COACH_FIRE',
];

const motivationScriptSchema = new mongoose.Schema(
    {
        situation: {
            type: String,
            required: true,
            enum: MOTIVATION_SITUATIONS,
            index: true,
        },
        language: {
            type: String,
            required: true,
            lowercase: true,
            trim: true,
            index: true,
        },
        persona: {
            type: String,
            required: true,
            enum: MOTIVATION_PERSONAS,
            index: true,
        },
        /** The opener text — always ends with ":\n" */
        text: {
            type: String,
            required: true,
            trim: true,
        },
        /** Who generated this: 'seed' | 'ai_groq' | 'ai_gemini' | 'ai_openrouter' | 'ai_sambanova' */
        source: {
            type: String,
            default: 'ai_groq',
            trim: true,
        },
        /** Admin can reject low-quality AI outputs */
        approved: {
            type: Boolean,
            default: true,
            index: true,
        },
        /** How many times this opener has been served (for rotation analytics) */
        usageCount: {
            type: Number,
            default: 0,
            min: 0,
        },
    },
    { timestamps: true }
);

// Compound index for the hot-path: random pick by situation+language+persona+approved
motivationScriptSchema.index(
    { situation: 1, language: 1, persona: 1, approved: 1 },
    { name: 'sit_lang_persona_approved' }
);

// Sparse unique index to prevent exact duplicate texts per combo
motivationScriptSchema.index(
    { situation: 1, language: 1, persona: 1, text: 1 },
    { unique: true, sparse: true, name: 'dedup_text' }
);

const MotivationScript = mongoose.model('MotivationScript', motivationScriptSchema);
export default MotivationScript;
