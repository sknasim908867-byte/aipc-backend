/**
 * Predictive MCQ Engine — RAG context + dynamic prompt + multi-agent QC pipeline.
 * Batches are checkpointed; partial progress survives network / nginx timeouts.
 * First batch runs alone so checkpoint + phased HTTP can return quickly.
 */
import {
  getExamIntelligence,
  buildDynamicExaminerPrompt,
  fetchPyqRagSnippets,
  normalizeExamKey,
} from './examIntelligenceService.js';
import { generateMcqsFromText } from './aiGenerationService.js';
import { runMcqQualityCritic, filterQuestionsByQuality, MIN_PASS_SCORE } from './mcqQualityCritic.js';
import { dedupeGeneratedQuestionsSemantically } from './semanticSearchService.js';
import { isEmbeddingEnabled } from './embeddingService.js';
import { AI_MCQ_MIN_QUESTIONS, AI_MCQ_MAX_QUESTIONS } from '../constants/aiMcqLimits.js';
import { collectEnvKeys } from './ApiKeyRotator.js';

const BUFFER_RATIO = 1.08;
const FAST_LARGE_MIN = Math.max(50, Number(process.env.MCQ_FAST_LARGE_MIN) || 80);

let cachedGroqKeyCount = null;
function getGroqKeyCount() {
  if (cachedGroqKeyCount != null) return cachedGroqKeyCount;
  const n = collectEnvKeys('GROQ_KEY').length;
  cachedGroqKeyCount = Math.max(1, Math.min(8, n || Number(process.env.MCQ_GROQ_KEY_COUNT) || 5));
  return cachedGroqKeyCount;
}

/** Large jobs (80–200 Q): turbo path — max parallel keys, no stagger, bigger batches. */
export function isLargeFastMcqJob(targetCount) {
  if (String(process.env.MCQ_FAST_LARGE || '1').trim() === '0') return false;
  const target = Math.min(
    AI_MCQ_MAX_QUESTIONS,
    Math.max(1, Number(targetCount) || AI_MCQ_MIN_QUESTIONS),
  );
  return target >= FAST_LARGE_MIN;
}

/** Use all configured Groq keys in parallel (one batch per key slot). */
function getParallelBatches(targetCount = 0) {
  const env = Number(process.env.MCQ_PARALLEL_BATCHES);
  const keyCap = getGroqKeyCount();
  if (Number.isFinite(env) && env > 0) {
    return Math.max(1, Math.min(keyCap, Math.trunc(env)));
  }
  if (isLargeFastMcqJob(targetCount)) {
    return Math.min(keyCap, 5);
  }
  return Math.min(5, keyCap);
}

/** Optimal batch size: regional Indic scripts run 8 per key cleanly without truncation; English 12-20. */
function isRegionalLanguage(outputLanguage) {
  const lang = String(outputLanguage || 'English').trim().toLowerCase();
  return Boolean(lang && lang !== 'english');
}

function getGenerationBatchSize(targetCount = 0, outputLanguage = 'English') {
  const envRaw = Number(process.env.MCQ_GENERATION_BATCH_SIZE);
  const regional = isRegionalLanguage(outputLanguage);
  if (Number.isFinite(envRaw) && envRaw > 0) {
    const base = Math.min(25, Math.max(8, Math.trunc(envRaw)));
    return regional ? Math.min(9, base) : base;
  }
  const target = Math.min(
    AI_MCQ_MAX_QUESTIONS,
    Math.max(1, Number(targetCount) || AI_MCQ_MIN_QUESTIONS),
  );
  if (regional) return target >= 80 ? 9 : 8;
  if (isLargeFastMcqJob(target)) return 20;
  if (target >= 50) return 16;
  const base = 12;
  if (getParallelBatches(target) >= 3 && base > 10 && target < 50) return 10;
  return base;
}

export const GENERATION_BATCH_SIZE = 12;
/** Minimum extra MCQs above target for critic/dedup headroom. */
const BUFFER_FLOOR_EXTRA = 5;
/** Stagger between parallel waves — 0 on large fast jobs. */
function getInterBatchDelayMs(targetCount = 0) {
  const env = Number(process.env.MCQ_INTER_BATCH_DELAY_MS);
  if (Number.isFinite(env) && env >= 0) return env;
  if (isLargeFastMcqJob(targetCount)) return 0;
  return getParallelBatches(targetCount) > 1 ? 500 : 0;
}
const CRITIC_SKIP = String(process.env.MCQ_SKIP_CRITIC || '').trim() === '1';
/** Batches per phased HTTP call (phase 2+) — keeps each request under CF timeout. */
export const MCQ_BATCHES_PER_PHASE = Math.max(
  1,
  Math.min(6, Number(process.env.MCQ_BATCHES_PER_PHASE) || 3),
);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeQuestionStem(row) {
  const raw = String(row?.question || row?.text || '').trim().toLowerCase();
  if (!raw) return '';
  // Keep Bengali/Hindi/etc. — ASCII-only [^a-z0-9] stripped all non-English stems to "".
  return raw.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').slice(0, 200);
}

/** Indic/regional scripts: allow shorter stems; Latin exams keep stricter floor. */
function isValidStemKey(key) {
  if (!key) return false;
  const len = [...key].length;
  return /[^\u0000-\u007f]/.test(key) ? len >= 4 : len >= 8;
}

function planGenerationBatches(totalCount, batchSize = getGenerationBatchSize()) {
  const sizes = [];
  let left = Math.max(1, Number(totalCount) || 1);
  while (left > 0) {
    const n = Math.min(batchSize, left);
    sizes.push(n);
    left -= n;
  }
  return sizes;
}

function mergeBatchRows(rawRows, seen, rows) {
  for (const row of rows || []) {
    const key = normalizeQuestionStem(row);
    if (!isValidStemKey(key) || seen.has(key)) continue;
    seen.add(key);
    rawRows.push(row);
  }
}

function buildSeenSet(rawRows) {
  const seen = new Set();
  for (const row of rawRows || []) {
    const key = normalizeQuestionStem(row);
    if (isValidStemKey(key)) seen.add(key);
  }
  return seen;
}

async function generateSingleBatch(wizard, intelligence, ragSnippets, targetExam, batchIndex, batchCount, totalBatches, signal) {
  const batchHint =
    totalBatches > 1
      ? `\n\nBatch ${batchIndex + 1}/${totalBatches}: generate ${batchCount} completely NEW MCQs. Do NOT repeat stems, concepts, or option sets from earlier batches in this session.`
      : '';
  const prompt = buildDynamicExaminerPrompt(wizard, intelligence, ragSnippets, batchCount) + batchHint;
  const rows = await generateMcqsFromText({
    text: prompt,
    requestedQuestions: batchCount,
    targetExam,
    pageRange: `predictive-b${batchIndex + 1}`,
    promptOverride: prompt,
    groqKeySlot: batchIndex % getGroqKeyCount(),
    signal,
  });
  return { batchIndex, rows: rows || [] };
}

async function emitBatchComplete(hooks, progress) {
  if (typeof hooks.onBatchComplete === 'function') {
    await hooks.onBatchComplete(progress);
  }
  await emitJobProgress(hooks, progress);
}

/** Report batch progress to BullMQ (via hooks.onJobProgress) for client polling. */
async function emitJobProgress(hooks, { batchIndex, totalBatches, phase }) {
  if (typeof hooks.onJobProgress !== 'function') return;
  const total = Math.max(1, Number(totalBatches) || 1);
  const batchesCompleted = Math.max(1, Number(batchIndex) + 1);
  let percentage;
  if (phase === 'finalizing') {
    percentage = 99;
  } else if (phase === 'complete') {
    percentage = 100;
  } else {
    // Cap at 99% during generation — finalize/complete steps reach 100%.
    percentage = Math.min(99, Math.round((batchesCompleted / total) * 100));
  }
  await hooks.onJobProgress({
    percentage,
    batchesCompleted,
    totalBatches: total,
    phase: phase || 'generating',
  });
}

/**
 * @param {object} [runOpts]
 * @param {number} [runOpts.startBatchIndex]
 * @param {number|null} [runOpts.maxBatchesThisRun]
 * @param {object[]} [runOpts.initialRows]
 */
async function generateBufferedMcqs(wizard, intelligence, ragSnippets, bufferCount, hooks = {}, runOpts = {}) {
  const { signal } = runOpts;
  const targetForSizing = Math.max(1, Number(wizard?.questionCount) || bufferCount);
  const batchSize = getGenerationBatchSize(targetForSizing, wizard?.outputLanguage);
  const batches = planGenerationBatches(bufferCount, batchSize);
  const targetExam = String(wizard.targetExam || '').slice(0, 120);
  const checkpointRows = Array.isArray(runOpts.initialRows) ? runOpts.initialRows : [];
  const rawRows = [...checkpointRows];
  const seen = buildSeenSet(rawRows);
  const questionTarget = Math.max(1, Number(wizard.questionCount) || 1);
  const minRowsToStopEarly = Math.min(bufferCount, questionTarget);
  let firstBatchError = null;

  const startBatchIndex = Math.max(0, Number(runOpts.startBatchIndex) || 0);
  const maxBatchesThisRun = runOpts.maxBatchesThisRun == null
    ? batches.length - startBatchIndex
    : Math.max(0, Math.min(Number(runOpts.maxBatchesThisRun) || 0, batches.length - startBatchIndex));

  let batchesRun = 0;
  const batchesAlreadyDone = startBatchIndex;

  // All planned batches already checkpointed — return saved rows for finalize.
  if (startBatchIndex >= batches.length && rawRows.length > 0) {
    return {
      rows: rawRows.slice(0, bufferCount),
      batchesRunThisCall: 0,
      lastBatchIndex: batches.length - 1,
      totalBatches: batches.length,
      batchesAlreadyDone,
    };
  }

  // Only HTTP phased mode needs batch 0 alone (maxBatchesThisRun === 1). Full jobs run all keys in parallel from 0.
  const phasedFirstSliceOnly = maxBatchesThisRun === 1;
  if (startBatchIndex === 0 && batches.length > 0 && phasedFirstSliceOnly) {
    try {
      const first = await generateSingleBatch(
        wizard,
        intelligence,
        ragSnippets,
        targetExam,
        0,
        batches[0],
        batches.length,
        signal,
      );
      mergeBatchRows(rawRows, seen, first.rows);
      batchesRun += 1;
      await emitBatchComplete(hooks, {
        batchIndex: 0,
        totalBatches: batches.length,
        rows: rawRows.slice(),
        bufferCount,
      });
    } catch (batchErr) {
      firstBatchError = batchErr;
      console.warn('[predictiveMcq] batch 1 failed:', batchErr?.message || batchErr);
      if (typeof hooks.onBatchError === 'function') {
        await hooks.onBatchError({
          batchIndex: 0,
          totalBatches: batches.length,
          error: batchErr,
          rows: rawRows,
        });
      }
      throw batchErr;
    }

    if (rawRows.length >= bufferCount || batchesRun >= maxBatchesThisRun) {
      return {
        rows: rawRows.slice(0, bufferCount),
        batchesRunThisCall: batchesRun,
        lastBatchIndex: 0,
        totalBatches: batches.length,
        batchesAlreadyDone,
      };
    }
  }

  const waveStartMin = phasedFirstSliceOnly && startBatchIndex === 0 ? 1 : startBatchIndex;

  const parallelBatches = getParallelBatches(targetForSizing);
  const interBatchDelayMs = getInterBatchDelayMs(targetForSizing);

  for (let waveStart = waveStartMin; waveStart < batches.length && batchesRun < maxBatchesThisRun; waveStart += parallelBatches) {
    if (waveStart > waveStartMin && interBatchDelayMs > 0) {
      await sleep(interBatchDelayMs);
    }

    const waveIndices = [];
    for (let j = 0; j < parallelBatches && waveStart + j < batches.length; j += 1) {
      if (batchesRun + waveIndices.length >= maxBatchesThisRun) break;
      waveIndices.push(waveStart + j);
    }
    if (!waveIndices.length) break;

    const waveResults = await Promise.all(
      waveIndices.map(async (batchIndex) => {
        try {
          return await generateSingleBatch(
            wizard,
            intelligence,
            ragSnippets,
            targetExam,
            batchIndex,
            batches[batchIndex],
            batches.length,
            signal,
          );
        } catch (batchErr) {
          return { batchIndex, rows: [], error: batchErr };
        }
      }),
    );

    waveResults.sort((a, b) => a.batchIndex - b.batchIndex);

    let waveFailed = false;
    for (const result of waveResults) {
      if (result.error) {
        waveFailed = true;
        if (!firstBatchError && result.batchIndex === 0) firstBatchError = result.error;
        console.warn(
          `[predictiveMcq] batch ${result.batchIndex + 1}/${batches.length} failed:`,
          result.error?.message || result.error,
        );
        if (typeof hooks.onBatchError === 'function') {
          await hooks.onBatchError({
            batchIndex: result.batchIndex,
            totalBatches: batches.length,
            error: result.error,
            rows: rawRows,
          });
        }
        continue;
      }
      mergeBatchRows(rawRows, seen, result.rows);
      batchesRun += 1;
      await emitBatchComplete(hooks, {
        batchIndex: result.batchIndex,
        totalBatches: batches.length,
        rows: rawRows.slice(),
        bufferCount,
      });
    }

    if (rawRows.length >= bufferCount) break;
    if (waveFailed) {
      if (rawRows.length >= minRowsToStopEarly) break;
      const waveErr = waveResults.find((r) => r.error)?.error;
      if (firstBatchError) throw firstBatchError;
      if (waveErr) throw waveErr;
      throw new Error(
        `MCQ generation stopped at ${rawRows.length}/${questionTarget} questions after a batch failed.`,
      );
    }
    if (batchesRun >= maxBatchesThisRun) break;
  }

  const isPhasedPartialRun = maxBatchesThisRun != null
    && maxBatchesThisRun < (batches.length - startBatchIndex);
  if (!isPhasedPartialRun && rawRows.length < questionTarget) {
    let topUpAttempts = 0;
    while (rawRows.length < questionTarget && topUpAttempts < 4) {
      topUpAttempts += 1;
      const needed = Math.min(getGenerationBatchSize(targetForSizing, wizard?.outputLanguage), questionTarget - rawRows.length + 3);
      try {
        const extra = await generateSingleBatch(
          wizard,
          intelligence,
          ragSnippets,
          targetExam,
          batches.length + topUpAttempts - 1,
          needed,
          batches.length + topUpAttempts,
        );
        mergeBatchRows(rawRows, seen, extra.rows);
      } catch (topUpErr) {
        console.warn('[predictiveMcq] top-up batch failed:', topUpErr?.message || topUpErr);
        if (rawRows.length >= minRowsToStopEarly) break;
        throw topUpErr;
      }
    }
  }

  if (!rawRows.length && startBatchIndex > 0 && Array.isArray(runOpts.initialRows) && runOpts.initialRows.length > 0) {
    return {
      rows: runOpts.initialRows.slice(0, bufferCount),
      batchesRunThisCall: 0,
      lastBatchIndex: Math.max(0, startBatchIndex - 1),
      totalBatches: batches.length,
    };
  }

  if (!rawRows.length) {
    throw firstBatchError || new Error('Predictive generator returned no questions.');
  }

  // Union checkpoint rows with newly generated rows — never drop saved progress.
  if (checkpointRows.length > 0) {
    const merged = [...checkpointRows];
    const mergeSeen = buildSeenSet(merged);
    mergeBatchRows(merged, mergeSeen, rawRows);
    rawRows.length = 0;
    merged.forEach((row) => rawRows.push(row));
  }

  const lastBatchIndex = Math.min(
    batches.length - 1,
    Math.max(startBatchIndex, startBatchIndex + batchesRun - 1),
  );

  return {
    rows: rawRows.slice(0, bufferCount),
    batchesRunThisCall: batchesRun,
    lastBatchIndex,
    totalBatches: batches.length,
    batchesAlreadyDone,
  };
}

export function computeGeneratorBufferCount(targetCount) {
  const target = Math.min(AI_MCQ_MAX_QUESTIONS, Math.max(1, Number(targetCount) || AI_MCQ_MIN_QUESTIONS));
  if (target <= 20) {
    return Math.min(200, target + 3);
  }
  if (isLargeFastMcqJob(target)) {
    return Math.min(200, target + 8);
  }
  return Math.min(200, Math.max(target + BUFFER_FLOOR_EXTRA, Math.ceil(target * BUFFER_RATIO)));
}

/** True when wizard should use phased HTTP (first batch ~8–12 Q, then continue). */
export function shouldUsePhasedMcqGeneration(targetCount, outputLanguage = 'English') {
  const buffer = computeGeneratorBufferCount(targetCount);
  return planGenerationBatches(buffer, getGenerationBatchSize(targetCount, outputLanguage)).length > 1;
}

function finalizeFromRawRows(rawRows, target, wizard, intelligence, ragSnippets, examKey) {
  const finalQuestions = rawRows.slice(0, target);
  const qualityReport = {
    minPassScore: MIN_PASS_SCORE,
    generated: rawRows.length,
    passedStrict: rawRows.length,
    rejected: 0,
    served: finalQuestions.length,
    target,
    avgAggregate: 0,
    criticSkipped: true,
  };

  return {
    questions: finalQuestions,
    qualityReport,
    semanticNearDuplicatesRemoved: 0,
    rejectedPreview: [],
  };
}

async function finalizePipeline(rawRows, target, wizard, intelligence, ragSnippets, examKey, hooks) {
  let passed = [];
  let rejected = [];
  let qualityReport = {};

  const criticMaxTarget = Math.max(
    AI_MCQ_MIN_QUESTIONS,
    Number(process.env.MCQ_CRITIC_MAX_TARGET) || 50,
  );
  const skipCriticForLargeJob = target > criticMaxTarget || isLargeFastMcqJob(target);

  if (CRITIC_SKIP || skipCriticForLargeJob) {
    const fallback = finalizeFromRawRows(rawRows, target, wizard, intelligence, ragSnippets, examKey);
    passed = fallback.questions;
    qualityReport = {
      ...fallback.qualityReport,
      criticSkipped: true,
      criticReason: CRITIC_SKIP
        ? 'MCQ_SKIP_CRITIC=1 — fast path'
        : `target ${target} > MCQ_CRITIC_MAX_TARGET (${criticMaxTarget}) — fast finalize for large jobs`,
    };
    rejected = [];
  } else {
    try {
      const scores = await runMcqQualityCritic(rawRows, wizard, intelligence, ragSnippets);
      ({ passed, rejected, qualityReport } = filterQuestionsByQuality(
        rawRows,
        scores,
        target,
        MIN_PASS_SCORE,
        { strictNoFiller: String(process.env.MCQ_STRICT_QUALITY || '0').trim() === '1' },
      ));
    } catch (criticErr) {
      console.warn('[predictiveMcq] critic failed — serving best raw rows:', criticErr?.message || criticErr);
      const fallback = finalizeFromRawRows(rawRows, target, wizard, intelligence, ragSnippets, examKey);
      passed = fallback.questions;
      qualityReport = fallback.qualityReport;
      rejected = [];
    }
  }

  let finalQuestions = passed.slice(0, target);

  if (finalQuestions.length < target && rawRows.length >= target) {
    const mergeSeen = buildSeenSet(finalQuestions);
    mergeBatchRows(finalQuestions, mergeSeen, rawRows);
    finalQuestions = finalQuestions.slice(0, target);
    qualityReport = {
      ...qualityReport,
      served: finalQuestions.length,
      rawBackfill: true,
    };
  }
  let semanticRemoved = 0;

  if (isEmbeddingEnabled() && passed.length > target && !isLargeFastMcqJob(target)) {
    try {
      const { unique, removedCount } = await dedupeGeneratedQuestionsSemantically(passed, {
        examKey,
        examName: wizard.targetExam,
        subject: wizard.subject,
      });
      semanticRemoved = removedCount;
      finalQuestions = unique.length >= target ? unique.slice(0, target) : passed.slice(0, target);
    } catch (dedupeErr) {
      console.warn('[predictiveMcq] semantic dedupe skipped:', dedupeErr?.message || dedupeErr);
      finalQuestions = passed.slice(0, target);
    }
  }

  if (finalQuestions.length === 0 && rawRows.length > 0) {
    finalQuestions = rawRows.slice(0, target);
    qualityReport = {
      ...qualityReport,
      served: finalQuestions.length,
      fallbackRaw: true,
    };
  }

  if (finalQuestions.length === 0) {
    throw new Error('Quality critic rejected all generated questions. Try again.');
  }

  return {
    questions: finalQuestions,
    qualityReport: {
      ...qualityReport,
      bufferGenerated: rawRows.length,
      generationBatches: planGenerationBatches(computeGeneratorBufferCount(target)).length,
      semanticNearDuplicatesRemoved: semanticRemoved,
      embeddingsEnabled: isEmbeddingEnabled(),
      pipeline: 'predictive-semantic-rag-multi-agent',
      partialFromCheckpoint: Boolean(hooks.fromCheckpoint),
    },
    rejectedPreview: rejected.slice(0, 5),
  };
}

/**
 * Full pipeline: Agent 1 generate (with buffer) → Agent 2 critic → top N serve.
 * @param {{ wizard: object, targetCount: number, userId?: string, hooks?: object, pipelineOptions?: object }} opts
 */
export async function runPredictiveMcqPipeline({ wizard, targetCount, userId, hooks = {}, pipelineOptions = {} }) {
  const target = Math.min(AI_MCQ_MAX_QUESTIONS, Math.max(1, Number(targetCount) || AI_MCQ_MIN_QUESTIONS));
  const bufferCount = computeGeneratorBufferCount(target);
  const totalBatches = planGenerationBatches(bufferCount, getGenerationBatchSize(target, wizard?.outputLanguage)).length;
  const examKey = normalizeExamKey(wizard.targetExam, wizard.subject);

  const fastLarge = isLargeFastMcqJob(target);
  const [intelligence, ragSnippets] = await Promise.all([
    getExamIntelligence(wizard.targetExam, wizard.subject, wizard.targetYear),
    fastLarge
      ? Promise.resolve([])
      : fetchPyqRagSnippets(examKey, wizard.topics, 5, {
          examName: wizard.targetExam,
          subject: wizard.subject,
        }),
  ]);

  const {
    startBatchIndex = 0,
    maxBatchesThisRun = null,
    initialRows = [],
    skipFinalize = false,
    signal,
  } = pipelineOptions;

  const batchResult = await generateBufferedMcqs(
    wizard,
    intelligence,
    ragSnippets,
    bufferCount,
    hooks,
    { startBatchIndex, maxBatchesThisRun, initialRows, signal },
  );

  const rawRows = batchResult.rows;
  const lastBatchIndex = batchResult.lastBatchIndex ?? 0;
  const batchesDone = Math.min(
    totalBatches,
    Math.max(lastBatchIndex + 1, (batchResult.batchesAlreadyDone ?? 0) + batchResult.batchesRunThisCall),
  );
  const allBatchesDone = batchesDone >= totalBatches;
  // Finalize once every batch has run — do not loop forever if dedup left rows < bufferCount.
  const generationIncomplete = skipFinalize || !allBatchesDone;

  if (generationIncomplete) {
    return {
      incomplete: true,
      rawRows,
      intelligence,
      ragSnippetCount: ragSnippets.length,
      batchesCompleted: batchesDone,
      totalBatches,
      bufferCount,
      target,
    };
  }

  await emitJobProgress(hooks, {
    batchIndex: Math.max(0, totalBatches - 1),
    totalBatches,
    phase: 'finalizing',
  });

  const finalized = await finalizePipeline(
    rawRows,
    target,
    wizard,
    intelligence,
    ragSnippets,
    examKey,
    hooks,
  );

  await emitJobProgress(hooks, {
    batchIndex: Math.max(0, totalBatches - 1),
    totalBatches,
    phase: 'complete',
  });

  return {
    incomplete: false,
    ...finalized,
    intelligence,
    ragSnippetCount: ragSnippets.length,
    batchesCompleted: totalBatches,
    totalBatches,
  };
}
