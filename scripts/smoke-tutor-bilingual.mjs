/**
 * Live bilingual tutor smoke (English + Bengali MCQ).
 * Usage: node scripts/smoke-tutor-bilingual.mjs
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { getAIExplanation } from '../services/AITutorManager.js';
import { isTutorExplanationGrounded } from '../utils/tutorMcqContext.js';

const uri = process.env.MONGO_URI?.trim();
if (!uri) {
  console.error('MONGO_URI missing');
  process.exit(1);
}

await mongoose.connect(uri, { serverSelectionTimeoutMS: 20_000 });

const cases = [
  {
    name: 'english',
    questionText: 'Which gas do plants absorb during photosynthesis?',
    correctOption: 'Carbon dioxide',
    userOption: 'Oxygen',
    options: [
      { id: 'a', text: 'Nitrogen' },
      { id: 'b', text: 'Oxygen' },
      { id: 'c', text: 'Carbon dioxide' },
      { id: 'd', text: 'Hydrogen' },
    ],
    replyLanguage: 'English',
  },
  {
    name: 'bengali',
    questionText: 'উদ্ভিদ সালোকসংশ্লেষণে কোন গ্যাস শোষণ করে?',
    correctOption: 'কার্বন ডাই অক্সাইড',
    userOption: 'অক্সিজেন',
    options: [
      { id: 'a', text: 'নাইট্রোজেন' },
      { id: 'b', text: 'অক্সিজেন' },
      { id: 'c', text: 'কার্বন ডাই অক্সাইড' },
      { id: 'd', text: 'হাইড্রোজেন' },
    ],
    replyLanguage: 'Bengali',
  },
];

let failed = 0;
for (const c of cases) {
  try {
    const out = await getAIExplanation({
      questionText: c.questionText,
      correctOption: c.correctOption,
      userOption: c.userOption,
      options: c.options,
      replyLanguage: c.replyLanguage,
      userId: null,
    });
    const text = String(out.explanationText || '').trim();
    const grounded = isTutorExplanationGrounded(c.questionText, c.correctOption, text);
    if (text.length < 40 || !grounded) {
      console.error(`FAIL ${c.name}: len=${text.length} grounded=${grounded}`);
      failed += 1;
      continue;
    }
    console.log(`PASS ${c.name}: ${out.generatedBy} (${text.length} chars)`);
    console.log(`  ${text.slice(0, 100).replace(/\s+/g, ' ')}…`);
  } catch (e) {
    console.error(`FAIL ${c.name}:`, e.message);
    failed += 1;
  }
}

await mongoose.disconnect();
process.exit(failed ? 1 : 0);
