/**
 * Smoke test: admin AI keys + MCQ waterfall (no HTTP, no wallet).
 * Usage on VPS: node scripts/smoke-mcq-ai.mjs
 */
import dotenv from 'dotenv';
dotenv.config();

import mongoose from 'mongoose';
import { loadAiKeysFromRedis, getAiKeysSummary } from '../services/aiKeyManager.js';
import { generateMcqsFromText } from '../services/aiGenerationService.js';
import AiProviderConfig from '../models/AiProviderConfig.js';

await loadAiKeysFromRedis();
console.log('=== AI keys ===');
console.log(JSON.stringify(getAiKeysSummary(), null, 2));

const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
if (uri) {
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 });
  const providers = await AiProviderConfig.find({ isActive: true }).sort({ order: 1 }).lean();
  console.log('=== Active providers ===');
  console.log(providers.map((p) => `${p.order}. ${p.providerName}`).join('\n') || '(none)');
}

const prompt =
  'Generate 3 NEET Biology MCQs on photosynthesis. JSON array only: [{"question":"...","options":["A","B","C","D"],"correctAnswer":0,"explanation":"..."}]';

console.log('=== generateMcqsFromText (3 MCQs) ===');
try {
  const rows = await generateMcqsFromText({
    text: 'NEET Biology: photosynthesis, chloroplast, Calvin cycle.',
    requestedQuestions: 3,
    targetExam: 'NEET',
    pageRange: 'smoke',
    promptOverride: prompt,
  });
  console.log('SUCCESS:', rows?.length, 'rows');
  console.log('Sample Q:', String(rows?.[0]?.question || rows?.[0]?.text || '').slice(0, 80));
} catch (err) {
  console.error('FAILED:', err?.message || err);
  process.exitCode = 1;
}

if (mongoose.connection.readyState === 1) await mongoose.disconnect();
