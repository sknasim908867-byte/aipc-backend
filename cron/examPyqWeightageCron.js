/**
 * Nightly PYQ weightage refresh — aggregates PyqItem → ExamPyqIntelligence.
 */
import cron from 'node-cron';
import { recomputeAllPyqIntelligence } from '../services/examIntelligenceService.js';

/** @type {import('node-cron').ScheduledTask | null} */
let weightageTask = null;

export async function runExamPyqWeightageJob() {
  const result = await recomputeAllPyqIntelligence();
  console.log(
    `[cron/examPyqWeightage] refreshed ${result.updated}/${result.examKeys} exam intelligence keys from PYQ lake.`,
  );
  return result;
}

export function startExamPyqWeightageCron() {
  if (weightageTask) return;
  weightageTask = cron.schedule(
    '30 2 * * *',
    () => {
      runExamPyqWeightageJob().catch((e) => {
        console.error('[cron/examPyqWeightage] job failed:', e?.message || e);
      });
    },
    { timezone: 'Asia/Kolkata' },
  );
  console.log('[cron/examPyqWeightage] scheduled daily 02:30 IST');
}

export function stopExamPyqWeightageCron() {
  if (weightageTask) {
    weightageTask.stop();
    weightageTask = null;
  }
}
