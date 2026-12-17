/**
 * Prove 5 Groq keys work in parallel — one pinned slot per concurrent batch.
 */
import dotenv from 'dotenv';
dotenv.config();

import { collectEnvKeys } from '../services/ApiKeyRotator.js';
import { generateMcqsFromText } from '../services/aiGenerationService.js';

const keys = collectEnvKeys('GROQ_KEY');
console.log(`Groq keys loaded: ${keys.length}`);
if (keys.length < 5) {
  console.warn('⚠️  Fewer than 5 keys — parallel test uses available slots only');
}

const prompt = 'Indian Polity: Parliament, President, Supreme Court. JSON MCQs only.';
const t0 = Date.now();

const results = await Promise.all(
  Array.from({ length: Math.min(5, keys.length || 5) }, (_, slot) =>
    generateMcqsFromText({
      text: prompt,
      requestedQuestions: 3,
      targetExam: 'UPSC',
      pageRange: `parallel-slot-${slot + 1}`,
      promptOverride: `${prompt}\n\nGenerate exactly 3 unique MCQs (parallel test slot ${slot + 1}).`,
      groqKeySlot: slot,
    }).then((rows) => ({ slot: slot + 1, ok: true, count: rows?.length || 0 }))
      .catch((err) => ({ slot: slot + 1, ok: false, error: err?.message })),
  ),
);

const sec = ((Date.now() - t0) / 1000).toFixed(1);
let failed = 0;
for (const r of results) {
  if (r.ok) {
    console.log(`✅ Slot ${r.slot} — ${r.count} MCQs`);
  } else {
    failed += 1;
    console.log(`❌ Slot ${r.slot} — ${r.error}`);
  }
}
console.log(`\nParallel wall time: ${sec}s (${results.length} concurrent Groq calls)`);
if (failed) process.exit(1);
console.log('✅ ALL PARALLEL GROQ SLOTS OK');
process.exit(0);
