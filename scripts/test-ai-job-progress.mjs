/**
 * Smoke test — BullMQ-style progress via runPredictiveMcqPipeline hooks.
 * Usage: node scripts/test-ai-job-progress.mjs
 */
import dotenv from 'dotenv';
dotenv.config();

import mongoose from 'mongoose';
import { MAIN_POOL_OPTIONS } from '../config/db.js';
import { runPredictiveMcqPipeline } from '../services/predictiveMcqPipeline.js';
import { getAiJobById, getAiJobQueue } from '../queues/aiJobQueue.js';

const progressSnapshots = [];

const mockBullJob = {
  id: 'progress-smoke',
  async updateProgress(payload) {
    const snap = { at: Date.now(), ...payload };
    progressSnapshots.push(snap);
    console.log('[updateProgress]', JSON.stringify(snap));
  },
};

const hooks = {
  onJobProgress: async (payload) => mockBullJob.updateProgress(payload),
};

const wizard = {
  targetExam: 'SSC CGL',
  subject: 'General Awareness',
  questionCount: 12,
  outputLanguage: 'English',
  topics: ['Current Affairs'],
  topicScope: 'chapters',
  preparationPhase: 'foundation',
  questionTypes: ['single'],
  difficultyDistribution: { easy: 30, moderate: 50, hard: 20 },
  targetYear: 2026,
};

async function verifyQueueReadable() {
  const queue = getAiJobQueue();
  if (!queue) {
    console.log('[queue] SKIP — Redis queue unavailable');
    return;
  }
  console.log('[queue] OK — Redis BullMQ queue connected');
  await queue.close().catch(() => {});
}

async function main() {
  await verifyQueueReadable();

  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGO_URI missing');
  await mongoose.connect(uri, MAIN_POOL_OPTIONS);
  console.log('[mongo] connected');

  console.log('[pipeline] starting 12-Q smoke (1–2 batches)…');
  const started = Date.now();

  const result = await runPredictiveMcqPipeline({
    wizard,
    targetCount: 12,
    userId: 'progress-smoke-user',
    hooks,
    pipelineOptions: {},
  });

  const elapsed = Math.round((Date.now() - started) / 1000);
  const percentages = progressSnapshots.map((p) => p.percentage);
  const monotonic = percentages.every((v, i) => i === 0 || v >= percentages[i - 1]);

  console.log('\n=== RESULT ===');
  console.log('elapsedSec:', elapsed);
  console.log('incomplete:', Boolean(result.incomplete));
  console.log('questions:', result.questions?.length ?? result.rawRows?.length ?? 0);
  console.log('progressEvents:', progressSnapshots.length);
  console.log('percentages:', percentages.join(' → '));
  console.log('monotonic:', monotonic);

  if (progressSnapshots.length < 1) {
    console.error('FAIL: no progress events recorded');
    process.exit(1);
  }
  if (!monotonic) {
    console.error('FAIL: progress not monotonically increasing');
    process.exit(1);
  }
  if (percentages[percentages.length - 1] < 95) {
    console.error('FAIL: final progress < 95%');
    process.exit(1);
  }

  console.log('PASS: live progress bridge OK');
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('FAIL:', err?.message || err);
  process.exit(1);
});
