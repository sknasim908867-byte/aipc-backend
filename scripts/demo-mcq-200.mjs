/**
 * Live demo log for 200-question AI generation (5 Groq keys parallel).
 * Usage: node scripts/demo-mcq-200.mjs
 */
import dotenv from 'dotenv';
dotenv.config();

import { collectEnvKeys } from '../services/ApiKeyRotator.js';
import {
  runPredictiveMcqPipeline,
  computeGeneratorBufferCount,
  shouldUsePhasedMcqGeneration,
} from '../services/predictiveMcqPipeline.js';

const TARGET = 200;
const wizard = {
  targetExam: 'UPSC',
  subject: 'Indian Polity',
  targetYear: 2027,
  questionCount: TARGET,
  topicScope: 'full_syllabus',
  topics: [],
  preparationPhase: 'foundation',
  difficultyDistribution: { easy: 30, moderate: 50, hard: 20 },
  questionTypes: ['single'],
  outputLanguage: 'English',
};

console.log('═══════════════════════════════════════════════════');
console.log('  AIPC — 200 MCQ AI GENERATION LIVE DEMO');
console.log('═══════════════════════════════════════════════════');
console.log(`Groq keys: ${collectEnvKeys('GROQ_KEY').length}`);
console.log(`Buffer target: ${computeGeneratorBufferCount(TARGET)} MCQs`);
console.log(`Phased HTTP: ${shouldUsePhasedMcqGeneration(TARGET)}`);
console.log(`Parallel batches: ${process.env.MCQ_PARALLEL_BATCHES || 5}`);
console.log('');

const t0 = Date.now();
let lastBatch = -1;

const pipeline = await runPredictiveMcqPipeline({
  wizard,
  targetCount: TARGET,
  hooks: {
    onBatchComplete: async ({ batchIndex, totalBatches, rows }) => {
      if (batchIndex === lastBatch) return;
      lastBatch = batchIndex;
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(
        `[${elapsed}s] ✅ Batch ${batchIndex + 1}/${totalBatches} done — ${rows.length} questions saved so far`,
      );
    },
  },
});

const totalSec = ((Date.now() - t0) / 1000).toFixed(1);
console.log('');
console.log('═══════════════════════════════════════════════════');
console.log(`  DONE in ${totalSec}s`);
console.log(`  Generated: ${pipeline.qualityReport?.bufferGenerated || '?'} raw`);
console.log(`  Served:    ${pipeline.questions?.length || 0} / ${TARGET}`);
console.log(`  Batches:   ${pipeline.qualityReport?.generationBatches || '?'}`);
console.log('═══════════════════════════════════════════════════');
if (pipeline.questions?.[0]) {
  console.log('\nSample Q1:', (pipeline.questions[0].text || pipeline.questions[0].question || '').slice(0, 120));
}
process.exit((pipeline.questions?.length || 0) >= TARGET ? 0 : 1);
