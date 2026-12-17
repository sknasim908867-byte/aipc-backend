/**
 * One-time: set MCQ waterfall order Groq → OpenRouter → SambaNova → Gemini.
 * Usage: node scripts/fix-mcq-waterfall-order.mjs
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const AiProviderConfig = (await import('../models/AiProviderConfig.js')).default;

const ORDER = [
  ['Groq', 1],
  ['Gemini', 2],
  ['OpenRouter', 3],
  ['SambaNova', 4],
];

await mongoose.connect(process.env.MONGO_URI);
for (const [name, order] of ORDER) {
  const r = await AiProviderConfig.updateOne({ providerName: name }, { $set: { order, isActive: true } });
  console.log(`${name} → order ${order}`, r.matchedCount ? 'updated' : 'not found');
}
const rows = await AiProviderConfig.find({}).sort({ order: 1 }).lean();
console.log('Current cascade:', rows.map((r) => `${r.order}. ${r.providerName} (errors=${r.errorCount})`).join(' | '));
await mongoose.disconnect();
