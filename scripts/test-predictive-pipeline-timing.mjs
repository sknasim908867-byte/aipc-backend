/**
 * Smoke: full predictive pipeline timing (connects Mongo).
 * Usage: node scripts/test-predictive-pipeline-timing.mjs [targetCount]
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const targetCount = Math.min(200, Math.max(10, Number(process.argv[2]) || 50));
const { runPredictiveMcqPipeline } = await import('../services/predictiveMcqPipeline.js');

await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });

const wizard = {
  targetExam: 'Radiotherapy Technologist',
  subject: 'anatomy',
  targetYear: 2026,
  questionCount: targetCount,
  topicScope: 'full_syllabus',
  topics: [],
  difficultyDistribution: { easy: 30, moderate: 50, hard: 20 },
  questionTypes: ['single'],
  preparationPhase: 'foundation',
  outputLanguage: 'English',
};

const t0 = Date.now();
const result = await runPredictiveMcqPipeline({ wizard, targetCount });
const ms = Date.now() - t0;

console.log(
  `OK: ${result.questions.length}/${targetCount} questions in ${ms}ms (${(ms / 1000).toFixed(1)}s)`,
);
console.log(
  `Batches: ${result.qualityReport.generationBatches} | criticSkipped: ${result.qualityReport.criticSkipped}`,
);

await mongoose.disconnect();
