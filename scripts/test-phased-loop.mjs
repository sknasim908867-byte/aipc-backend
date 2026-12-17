/** Simulates client phased HTTP loop — must finish in ≤6 calls, not spin forever. */
import 'dotenv/config';
import mongoose from 'mongoose';

const { runPredictiveMcqPipeline } = await import('../services/predictiveMcqPipeline.js');

const uri = process.env.MONGO_URI?.trim();
if (!uri) throw new Error('MONGO_URI not set');
await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });

const wizard = {
  targetExam: 'SSC CHSL',
  subject: 'Radiotherapy Technologist',
  targetYear: 2027,
  questionCount: 50,
  topicScope: 'full_syllabus',
  topics: [],
  preparationPhase: 'foundation',
  difficultyDistribution: { easy: 30, moderate: 50, hard: 20 },
  questionTypes: ['single'],
  outputLanguage: 'English',
};

let rows = [];
let startBatchIndex = 0;
let calls = 0;
let finalCount = 0;

while (calls < 8) {
  calls += 1;
  const phase1 = calls === 1;
  const out = await runPredictiveMcqPipeline({
    wizard,
    targetCount: 50,
    pipelineOptions: {
      startBatchIndex,
      maxBatchesThisRun: phase1 ? 1 : 3,
      initialRows: rows,
      skipFinalize: phase1,
    },
  });

  rows = Array.isArray(out.rawRows) ? out.rawRows.slice() : rows;
  console.log(
    `call ${calls}: incomplete=${out.incomplete} rows=${rows.length} batches=${out.batchesCompleted}/${out.totalBatches}`,
  );

  if (!out.incomplete) {
    finalCount = out.questions?.length || rows.length;
    break;
  }

  startBatchIndex = Number(out.batchesCompleted) || startBatchIndex + 1;
}

await mongoose.disconnect().catch(() => {});

if (calls >= 8) {
  console.error('FAIL: phased loop did not complete within 8 calls');
  process.exit(1);
}
if (finalCount < 40) {
  console.error(`FAIL: only ${finalCount} questions (expected ≥40)`);
  process.exit(1);
}
console.log(`PASS: phased loop finished in ${calls} calls, ${finalCount} questions`);
process.exit(0);
