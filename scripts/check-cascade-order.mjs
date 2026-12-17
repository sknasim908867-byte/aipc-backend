import dotenv from 'dotenv';
import mongoose from 'mongoose';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const AiProviderConfig = (await import('../models/AiProviderConfig.js')).default;

await mongoose.connect(process.env.MONGO_URI);
const rows = await AiProviderConfig.find({ isActive: true }).sort({ order: 1 }).lean();
console.log('Active MCQ waterfall order (Mongo AiProviderConfig):');
for (const r of rows) {
  console.log(`  ${r.order}. ${r.providerName} (active=${r.isActive}, errors=${r.errorCount || 0})`);
}
await mongoose.disconnect();
