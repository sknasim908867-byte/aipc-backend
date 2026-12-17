/** Phase-1 smoke — first batch returns quickly for large papers. */
import dotenv from 'dotenv';
dotenv.config();
import { shouldUsePhasedMcqGeneration, runPredictiveMcqPipeline } from '../services/predictiveMcqPipeline.js';

const wizard = {
  targetExam: 'UPSC',
  subject: 'Polity',
  targetYear: 2027,
  questionCount: 50,
  topicScope: 'full_syllabus',
  topics: [],
  preparationPhase: 'foundation',
  difficultyDistribution: { easy: 30, moderate: 50, hard: 20 },
  questionTypes: ['single'],
};

console.log('200Q phased?', shouldUsePhasedMcqGeneration(200));
console.log('50Q phased?', shouldUsePhasedMcqGeneration(50));

const t0 = Date.now();
const p1 = await runPredictiveMcqPipeline({
  wizard,
  targetCount: 50,
  pipelineOptions: { maxBatchesThisRun: 1, skipFinalize: true },
});
const sec = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`Phase1: ${sec}s — ${p1.rawRows?.length || 0} rows, incomplete=${p1.incomplete}`);
if (!p1.rawRows?.length) {
  console.error('FAIL: no rows from phase 1');
  process.exit(1);
}
console.log('Sample:', (p1.rawRows[0]?.question || p1.rawRows[0]?.text || '').slice(0, 100));
console.log('PASS');
