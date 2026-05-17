import mongoose from 'mongoose';

const aiProviderConfigSchema = new mongoose.Schema(
    {
        providerName: {
            type: String,
            required: true,
            trim: true,
        },
        order: {
            type: Number,
            required: true,
        },
        isActive: {
            type: Boolean,
            default: true,
        },
        errorCount: {
            type: Number,
            default: 0,
        },
        reportCount: {
            type: Number,
            default: 0,
        },
        /**
         * Optional per-provider model id for the AI Tutor cascade only.
         * Empty = use env/code defaults (`GROQ_TUTOR_MODEL`, `GEMINI_TUTOR_MODEL`, etc.).
         */
        tutorModel: {
            type: String,
            default: '',
            trim: true,
            maxlength: 120,
        },
    },
    { timestamps: true }
);

aiProviderConfigSchema.index({ order: 1 });
aiProviderConfigSchema.index({ providerName: 1 }, { unique: true });

export default mongoose.models.AiProviderConfig ||
    mongoose.model('AiProviderConfig', aiProviderConfigSchema);
