import AiProviderConfig from '../models/AiProviderConfig.js';

const DEFAULT_PROVIDERS = [
    { providerName: 'Groq', order: 1, isActive: true, errorCount: 0, reportCount: 0 },
    { providerName: 'Gemini', order: 2, isActive: true, errorCount: 0, reportCount: 0 },
    { providerName: 'OpenRouter', order: 3, isActive: true, errorCount: 0, reportCount: 0 },
    { providerName: 'SambaNova', order: 4, isActive: true, errorCount: 0, reportCount: 0 },
];

/**
 * Runs after MongoDB is connected. Inserts default cascade rows if the collection is empty.
 */
export async function seedAiProvidersIfEmpty() {
    const count = await AiProviderConfig.countDocuments();
    if (count > 0) return;

    await AiProviderConfig.insertMany(DEFAULT_PROVIDERS);
    console.log('🌱 [seedAiProviders] AiProviderConfig was empty — seeded Groq → Gemini → OpenRouter → SambaNova.');
}
