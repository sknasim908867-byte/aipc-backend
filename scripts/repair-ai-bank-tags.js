#!/usr/bin/env node
/**
 * One-off: fix AI banks missing bank-level tags (chunked upload bug).
 * Run on server: node scripts/repair-ai-bank-tags.js
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '../.env') });

const uri = process.env.MONGO_URI;
if (!uri) {
  console.error('MONGO_URI required');
  process.exit(1);
}

await mongoose.connect(uri);
const QB = mongoose.connection.collection('questionbanks');

const cursor = QB.find({
  isActive: { $ne: false },
  $or: [
    { isGlobal: true },
    { 'questions.tags': /^AI Generated$/i },
  ],
});

let fixed = 0;
for await (const doc of cursor) {
  const tags = Array.isArray(doc.tags) ? [...doc.tags] : [];
  const hasAi = tags.some((t) => String(t).toLowerCase() === 'ai generated');
  if (hasAi && doc.isGlobal === true && doc.isPublished !== false) continue;

  const updates = {};
  if (!hasAi) {
    updates.tags = [...new Set(['AI Generated', 'Unique MCQs', ...tags])];
  }
  if (doc.isGlobal !== true) updates.isGlobal = true;
  if (doc.isPublished === false) updates.isPublished = true;
  if (!doc.paidConfig?.isPaid) {
    updates.paidConfig = { isPaid: false, priceGold: 0, freePreviewCount: 9999 };
  }

  if (Object.keys(updates).length) {
    await QB.updateOne({ _id: doc._id }, { $set: updates });
    fixed += 1;
    console.log('✅', doc.title, doc._id.toString());
  }
}

console.log(`\nRepaired ${fixed} bank(s).`);
await mongoose.disconnect();
