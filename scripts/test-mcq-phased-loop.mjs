/** Simulates client phased loop — phase 1 then phase 2 until complete. */
import dotenv from 'dotenv';
dotenv.config();

import {
  shouldUsePhasedMcqGeneration,
  runPredictiveMcqPipeline,
  computeGeneratorBufferCount,
} from '../services/predictiveMcqPipeline.js';

const TARGET = Number(process.argv[2]) || 50;

const wizard = {
  targetExam: 'UPSC',
  subject: 'Polity',
  targetYear: 2027,
  questionCount: TARGET,
  topicScope: 'full_syllabus',
  topics: [],
  preparationPhase: 'foundation',
  difficultyDistribution: { easy: 30, moderate: 50, hard: 20 },
  questionTypes: ['single'],
  outputLanguage: 'English',
};

console.log(`Target: ${TARGET}, buffer: ${computeGeneratorBufferCount(TARGET)}, phased: ${shouldUsePhasedMcqGeneration(TARGET)}`);

const t0 = Date.now();
let rawRows = [];
let startBatchIndex = 0;
let phase = 1;

while (true) {
  const phase1Only = phase === 1 && shouldUsePhasedMcqGeneration(TARGET);
  const p = await runPredictiveMcqPipeline({
    wizard,
    targetCount: TARGET,
    pipelineOptions: {
      startBatchIndex,
      initialRows: rawRows,
      maxBatchesThisRun: phase1Only ? 1 : 3,
      skipFinalize: phase1Only,
    },
  });

  rawRows = p.rawRows || p.questions || rawRows;
  console.log(
    `Phase ${phase}: incomplete=${Boolean(p.incomplete)}, rows=${rawRows.length}, batches=${p.batchesCompleted}/${p.totalBatches}`,
  );

  if (!p.incomplete) {
    const served = p.questions?.length || 0;
    console.log(`DONE in ${((Date.now() - t0) / 1000).toFixed(1)}s — served ${served}/${TARGET}`);
    process.exit(served >= TARGET ? 0 : 1);
  }

  startBatchIndex = p.batchesCompleted ?? startBatchIndex;
  phase = 2;
  if (startBatchIndex > 40) {
    console.error('Too many phases');
    process.exit(1);
  }
}
