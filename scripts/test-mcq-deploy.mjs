/**
 * Post-deploy smoke test — Groq batch + optional full pipeline (needs Mongo).
 */
import dotenv from 'dotenv';
dotenv.config();
import mongoose from 'mongoose';
import { collectEnvKeys } from '../services/ApiKeyRotator.js';
import { generateMcqsFromText } from '../services/aiGenerationService.js';

const runPipeline = process.argv.includes('--pipeline');

async function connectMongo() {
  const uri = process.env.MONGO_URI?.trim();
  if (!uri) throw new Error('MONGO_URI not set');
  if (mongoose.connection.readyState >= 1) return;
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 15000,
    maxPoolSize: 5,
  });
  console.log('MongoDB connected');
}

console.log('Keys:', {
  groq: collectEnvKeys('GROQ_KEY').length,
  sambanova: collectEnvKeys('SAMBANOVA_KEY').length,
  gemini: collectEnvKeys('GEMINI_KEY').length,
});
console.log('Env:', {
  MCQ_INTER_BATCH_DELAY_MS: process.env.MCQ_INTER_BATCH_DELAY_MS,
  MCQ_GENERATION_BATCH_SIZE: process.env.MCQ_GENERATION_BATCH_SIZE,
  MCQ_SKIP_CRITIC: process.env.MCQ_SKIP_CRITIC,
  EMBEDDING_DISABLE: process.env.EMBEDDING_DISABLE,
});

const t0 = Date.now();
const rows = await generateMcqsFromText({
  text: 'Radiotherapy anatomy: LINAC, isocenter, MLC, DVH, fractionation.',
  requestedQuestions: 12,
  targetExam: 'General Competitive Exam',
  pageRange: 'deploy-test',
});
const sec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`Groq batch: ${rows?.length || 0} MCQs in ${sec}s`);
if (!rows?.length) {
  console.error('FAIL: no questions from Groq');
  process.exit(1);
}

if (runPipeline) {
  await connectMongo();
  const { runPredictiveMcqPipeline } = await import('../services/predictiveMcqPipeline.js');
  const wizard = {
    targetExam: 'General Competitive Exam',
    subject: 'Radiotherapy anatomy',
    targetYear: 2027,
    questionCount: 50,
    topicScope: 'full_syllabus',
    topics: [],
    preparationPhase: 'foundation',
    difficultyDistribution: { easy: 30, moderate: 50, hard: 20 },
    questionTypes: ['single'],
  };
  const t1 = Date.now();
  const out = await runPredictiveMcqPipeline({ wizard, targetCount: 50 });
  const sec2 = ((Date.now() - t1) / 1000).toFixed(1);
  console.log(
    `Pipeline 50Q: ${out.questions?.length || 0} questions in ${sec2}s (batches: ${out.qualityReport?.generationBatches}, under100s: ${Number(sec2) < 95})`,
  );
  if ((out.questions?.length || 0) < 50) {
    console.error('FAIL: expected 50 questions');
    process.exit(1);
  }
  if (Number(sec2) >= 95) {
    console.warn('WARN: pipeline >= 95s — Cloudflare 524 risk');
  }
}

console.log('PASS: deploy smoke test OK');
await mongoose.disconnect().catch(() => {});
process.exit(0);
