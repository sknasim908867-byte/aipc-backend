/**
 * Live-only probe: Mongo + getAIExplanation (no ApiKeyRotator unit tests).
 * Run on server: cd /home/ubuntu/aipc-backend && node scripts/smoke-live-tutor-only.mjs
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '..', '.env') });

const uri = process.env.MONGO_URI?.trim();
if (!uri) {
    console.error('❌ MONGO_URI missing');
    process.exit(1);
}

await mongoose.connect(uri, { serverSelectionTimeoutMS: 20_000 });

try {
    const { default: AiProviderConfig } = await import('../models/AiProviderConfig.js');
    const providers = await AiProviderConfig.find({ isActive: true }).sort({ order: 1 }).lean();
    console.log(
        'Active AiProviderConfig:',
        providers.length ? providers.map((p) => `${p.providerName}(order=${p.order})`).join(' → ') : '(none)',
    );
} catch (e) {
    console.warn('⚠️  Could not list AiProviderConfig:', e.message);
}

const { getAIExplanation } = await import('../services/AITutorManager.js');

try {
    const out = await getAIExplanation({
        questionText: 'What is 2 + 2?',
        correctOption: '4',
        userOption: '3',
        userId: null,
    });
    console.log('✅ Live getAIExplanation OK — provider:', out.generatedBy);
    console.log('   Preview:', String(out.explanationText).slice(0, 140).replace(/\s+/g, ' '), '…');
} catch (e) {
    console.error('❌ Live getAIExplanation FAILED:', e.message);
    process.exitCode = 1;
} finally {
    await mongoose.disconnect().catch(() => {});
}
