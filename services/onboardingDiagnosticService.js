/**
 * Onboarding diagnostic — 13 free MCQs in the student's chosen language, auto bank create.
 */
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import QuestionBank from '../models/QuestionBank.js';
import User from '../models/userModel.js';
import { generateMcqsFromText } from './aiGenerationService.js';
import {
  buildDynamicExaminerPrompt,
  cleanExamDisplayName,
  fetchPyqRagSnippets,
  getExamIntelligence,
  normalizeExamKey,
} from './examIntelligenceService.js';
import {
  ONBOARDING_DIAGNOSTIC_DURATION_MINUTES,
  ONBOARDING_DIAGNOSTIC_QUESTION_COUNT,
} from '../constants/onboardingDiagnostic.js';
import {
  filterQuestionsByQuality,
  MIN_PASS_SCORE,
  runMcqQualityCritic,
} from './mcqQualityCritic.js';
import { buildOnboardingFallbackQuestions } from './onboardingDiagnosticFallback.js';
import { buildShuffledMcqOptions } from './mcqOptionShuffle.js';

const makeOptId = () => crypto.randomBytes(4).toString('hex');

const INVALID_CORRECT_INDEX = -1;

function normalizeCorrectIndex(raw, numOptions, optionTexts = []) {
  if (numOptions < 2) return INVALID_CORRECT_INDEX;

  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const i = Math.trunc(raw);
    if (i >= 0 && i < numOptions) return i;
    return INVALID_CORRECT_INDEX;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return INVALID_CORRECT_INDEX;
    const matchTextIdx = optionTexts.findIndex(
      (opt) => opt.trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (matchTextIdx >= 0) return matchTextIdx;
    const cleaned = trimmed.replace(/^option\s+/i, '').trim();
    if (/^\d+$/.test(cleaned)) {
      const idx = parseInt(cleaned, 10);
      if (idx >= 0 && idx < numOptions) return idx;
    }
    const c = cleaned.toUpperCase().charAt(0);
    if (c >= 'A' && c <= 'Z') {
      const i = c.charCodeAt(0) - 65;
      if (i >= 0 && i < numOptions) return i;
    }
    return INVALID_CORRECT_INDEX;
  }
  return INVALID_CORRECT_INDEX;
}

function mapRowToQuestion(row) {
  const qText = (row.question || row.text || '').trim();
  const rawOpts = Array.isArray(row.options) ? row.options : [];
  const optionTexts = rawOpts.map((o) => {
    if (typeof o === 'string') return o.trim();
    if (o && typeof o.text === 'string') return o.text.trim();
    return String(o ?? '').trim();
  }).filter(Boolean);

  if (optionTexts.length < 2 || !qText) return null;

  const rawAnswer = row.correctAnswer !== undefined ? row.correctAnswer : (row.correct !== undefined ? row.correct : row.answer);
  const correctIdx = normalizeCorrectIndex(rawAnswer, optionTexts.length, optionTexts);
  if (correctIdx === INVALID_CORRECT_INDEX) return null;

  const explanation = (row.explanation || row.solution || '').trim();
  const difficulty = ['Easy', 'Moderate', 'Hard'].includes(row.difficulty) ? row.difficulty : 'Moderate';
  const topic = String(row.topic || row.chapter || 'General').trim() || 'General';

  return {
    _id: new mongoose.Types.ObjectId(),
    text: qText,
    type: 'MCQ',
    difficulty,
    marks: 4,
    negativeMarks: 1,
    options: buildShuffledMcqOptions(optionTexts, correctIdx, makeOptId),
    solution: { text: explanation || '' },
    topic,
    tags: [topic],
  };
}

/** Three small balanced batches (5+5+4) — parallel across Groq keys for ~3-5s generation. */
export const ONBOARDING_BATCH_SIZES = [5, 5, 4];

/** Regional scripts (Bengali, Hindi, Tamil, …) run cleanly as 3 parallel batches (5+4+4). */
export function resolveOnboardingBatchSizes(outputLanguage) {
  const lang = String(outputLanguage || 'English').trim().toLowerCase();
  if (lang && lang !== 'english') {
    return [5, 4, 4];
  }
  return [...ONBOARDING_BATCH_SIZES];
}

function isRegionalOnboardingLang(ctx) {
  const lang = String(ctx?.wizard?.outputLanguage || 'English').trim().toLowerCase();
  return Boolean(lang && lang !== 'english');
}

function resolveOnboardingTopUpBatchCount(shortfall, ctx) {
  if (isRegionalOnboardingLang(ctx)) {
    return Math.min(3, Math.max(2, shortfall + 1));
  }
  return Math.min(8, shortfall + 3);
}

function dedupeRawRows(rows, seen = new Set()) {
  const out = [];
  for (const row of rows || []) {
    const key = String(row?.question || row?.text || '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .slice(0, 120);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

function mapRawRowsToQuestions(rawRows) {
  const mapped = [];
  const mappedSeen = new Set();
  for (const row of rawRows) {
    const q = mapRowToQuestion(row);
    if (!q) continue;
    const key = q.text.toLowerCase().replace(/\s+/g, ' ').slice(0, 120);
    if (mappedSeen.has(key)) continue;
    mappedSeen.add(key);
    mapped.push(q);
    if (mapped.length >= ONBOARDING_DIAGNOSTIC_QUESTION_COUNT) break;
  }
  return mapped;
}

function inferDiagnosticSubject(cleanExamName, explicitSubject) {
  const sub = String(explicitSubject || '').trim();
  if (sub && sub.toLowerCase() !== 'general') return sub;
  const e = String(cleanExamName || '').toLowerCase();
  if (/neet|aiims|medical|mbbs|bds|norcet|nursing|paramedical|jipmer|pgimer|wbhrb|pharm|gpat|bpt|ayush|gnm|anm|mlt|radiograph|radiother/.test(e)) {
    return 'Biology, Chemistry, Physics & Medical Basics';
  }
  if (/jee|gate|bitsat|wbjee|mht cet|eamcet|kcet|keam|viteee|srmjeee|tnea|engineering|polytechnic|jexpo|jeecup|iti/.test(e)) {
    return 'Mathematics, Physics, Chemistry & Core Aptitude';
  }
  if (/cbse|icse|isc|wbbse|wbchse|madhyamik|board exam|class 10|class 12|bseb|sslc|puc|rbse|mpbse|nios|navodaya|jnvst|sainik|aissee|ntse|nmms|olympiad/.test(e)) {
    return 'Mathematics, Science, Social Studies & English';
  }
  if (/cuet|iit jam|nimcet|university|semester/.test(e)) {
    return 'Domain Core, Verbal & Quantitative Aptitude';
  }
  if (/\bca\b|icai|\bcs\b|icsi|cseet|\bcma\b|icmai|\bcfa\b|\bfrm\b|acca|commerce|account/.test(e)) {
    return 'Accountancy, Business Law, Economics & Aptitude';
  }
  if (/tet|ctet|net|csir|kvs|nvs|b\.ed|d\.el\.ed|\bset\b|wbset|mh-set|kset/.test(e)) {
    return 'Child Pedagogy, Subject Fundamentals & Teaching Aptitude';
  }
  if (/clat|ailet|lsat|cat|xat|mat|snap|nmat|cmat|mba|judicia|pcs-j|bar council/.test(e)) {
    return 'Reasoning, Reading Comprehension & Legal/Quantitative Aptitude';
  }
  if (/ielts|toefl|pte|duolingo|gre|gmat|sat|nid|nift|uceed|ceed|nata/.test(e)) {
    return 'Verbal Reasoning, Reading Comprehension & Analytical Aptitude';
  }
  if (/upsc|wbcs|bpsc|uppsc|mpsc|tnpsc|kpsc|rpsc|state psc/.test(e)) {
    return 'Indian Polity, History, Geography, Economy & General Studies';
  }
  if (/ssc|rrb|railway|ibps|sbi|bank|rbi|lic|insurance|police|nda|cds|afcat|agniveer|clerkship|patwari|lekhpal|vdo|panchayat|food si|gds/.test(e)) {
    return 'Quantitative Aptitude, Reasoning, English & General Awareness';
  }
  return cleanExamName ? `${cleanExamName} Core Concepts & General Aptitude` : 'General';
}

async function buildOnboardingWizardContext({
  targetExam,
  outputLanguage = 'English',
  subject = 'General',
}) {
  const examName = cleanExamDisplayName(targetExam) || 'General Competitive Exam';
  const lang = String(outputLanguage || 'English').trim() || 'English';
  const resolvedSubject = inferDiagnosticSubject(examName, subject);
  const targetYear = new Date().getFullYear() + 1;

  const wizard = {
    targetExam: examName,
    subject: resolvedSubject,
    targetYear,
    topicScope: 'full_syllabus',
    preparationPhase: 'revision',
    difficultyDistribution: { easy: 40, moderate: 45, hard: 15 },
    questionTypes: ['single'],
    topics: [],
    includeMistakes: true,
    outputLanguage: lang,
  };

  const intelligence = await getExamIntelligence(examName, resolvedSubject, targetYear);
  const examKey = normalizeExamKey(examName, resolvedSubject);
  const ragSnippets = await fetchPyqRagSnippets(examKey, [], 5, {
    examName,
    subject,
  });

  return { examName, wizard, intelligence, ragSnippets, examKey, batchSizes: resolveOnboardingBatchSizes(lang) };
}

const ONBOARDING_MIN_SERVE = 6;
const ONBOARDING_CRITIC_MIN_SCORE = 6;

async function applyOnboardingQualityGate(rawRows, ctx) {
  let passed = [];
  let qualityReport = { criticSkipped: false, fallbackRaw: false };

  const dedupedEarly = dedupeRawRows(rawRows);
  if (dedupedEarly.length >= ONBOARDING_DIAGNOSTIC_QUESTION_COUNT) {
    return {
      passed: dedupedEarly.slice(0, ONBOARDING_DIAGNOSTIC_QUESTION_COUNT),
      qualityReport: { fastPath: true, criticSkipped: true },
    };
  }

  try {
    const scores = await runMcqQualityCritic(
      rawRows,
      ctx.wizard,
      ctx.intelligence,
      ctx.ragSnippets,
    );
    ({ passed, qualityReport } = filterQuestionsByQuality(
      rawRows,
      scores,
      ONBOARDING_DIAGNOSTIC_QUESTION_COUNT,
      ONBOARDING_CRITIC_MIN_SCORE,
      { strictNoFiller: false },
    ));
  } catch (criticErr) {
    console.warn('[onboardingDiagnostic] critic skipped:', criticErr?.message || criticErr);
    qualityReport = { criticSkipped: true, fallbackRaw: true };
  }

  if (passed.length < ONBOARDING_DIAGNOSTIC_QUESTION_COUNT && rawRows.length > passed.length) {
    passed = dedupeRawRows(rawRows);
    qualityReport = { ...qualityReport, fallbackRaw: true };
  }

  if (passed.length < ONBOARDING_MIN_SERVE) {
    throw new Error(
      `Only ${passed.length}/${ONBOARDING_DIAGNOSTIC_QUESTION_COUNT} welcome MCQs could be generated. Please try again.`,
    );
  }

  return {
    passed: passed.slice(0, ONBOARDING_DIAGNOSTIC_QUESTION_COUNT),
    qualityReport,
  };
}

async function generateOnboardingBatch(batchIndex, ctx, existingRawRows, hooks = {}, opts = {}) {
  const batchSizes = ctx?.batchSizes || ONBOARDING_BATCH_SIZES;
  const batchCount = Number.isFinite(opts.count) ? opts.count : batchSizes[batchIndex];
  if (!batchCount || batchCount < 1) return existingRawRows;

  const seen = new Set(
    existingRawRows.map((row) =>
      String(row?.question || row?.text || '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .slice(0, 120),
    ).filter(Boolean),
  );
  const rawRows = [...existingRawRows];

  const batchLabel = opts.batchLabel
    || `${Math.min(batchIndex + 1, batchSizes.length)}/${batchSizes.length}`;
  const extraHint = String(opts.extraHint || '').trim();
  const batchHint = `\n\nBatch ${batchLabel}: generate ${batchCount} completely NEW MCQs. Do NOT repeat stems from earlier batches.${extraHint ? extraHint : ''}`;

  console.log('[onboarding-ai] batch-start', JSON.stringify({
    batchIndex,
    batchLabel,
    batchCount,
    existingRows: existingRawRows.length,
    exam: ctx.examName,
    lang: ctx.wizard?.outputLanguage,
  }));

  const prompt = buildDynamicExaminerPrompt(
    ctx.wizard,
    ctx.intelligence,
    ctx.ragSnippets,
    batchCount,
  ) + batchHint;

  const rows = await generateMcqsFromText({
    text: prompt,
    requestedQuestions: batchCount,
    targetExam: ctx.examName,
    pageRange: `onboarding-diagnostic-b${batchIndex + 1}`,
    promptOverride: prompt,
    groqKeySlot: Number.isInteger(opts.groqKeySlot) ? opts.groqKeySlot : batchIndex,
  });

  let incoming = dedupeRawRows(rows, seen);
  const minExpected = isRegionalOnboardingLang(ctx)
    ? Math.max(1, Math.floor(batchCount * 0.34))
    : Math.max(2, Math.floor(batchCount * 0.5));
  if (incoming.length < minExpected) {
    console.warn('[onboarding-ai] batch-underfill-retry', JSON.stringify({
      batchIndex,
      expected: batchCount,
      got: incoming.length,
    }));
    const retryHint = `${batchHint}\n\nIMPORTANT: Previous attempt returned too few questions. Return exactly ${batchCount} valid MCQs in JSON.`;
    const retryPrompt = buildDynamicExaminerPrompt(
      ctx.wizard,
      ctx.intelligence,
      ctx.ragSnippets,
      batchCount,
    ) + retryHint;
    const retryRows = await generateMcqsFromText({
      text: retryPrompt,
      requestedQuestions: batchCount,
      targetExam: ctx.examName,
      pageRange: `onboarding-diagnostic-b${batchIndex + 1}-retry`,
      promptOverride: retryPrompt,
    });
    incoming = dedupeRawRows([...incoming, ...dedupeRawRows(retryRows, seen)], seen);
  }

  for (const row of incoming) {
    rawRows.push(row);
  }

  console.log('[onboarding-ai] batch-done', JSON.stringify({
    batchIndex,
    batchLabel,
    generated: incoming.length,
    totalRows: rawRows.length,
  }));

  if (typeof hooks?.onBatchComplete === 'function') {
    await hooks.onBatchComplete({
      batchIndex,
      totalBatches: batchSizes.length,
      rows: rawRows.slice(),
      bufferCount: ONBOARDING_DIAGNOSTIC_QUESTION_COUNT + 3,
    });
  }

  return rawRows;
}

/** Phase 1 — batch 0 only (fast HTTP). */
export async function generateOnboardingDiagnosticPhase1(params, hooks = {}) {
  const ctx = await buildOnboardingWizardContext(params);
  const rawRows = await generateOnboardingBatch(0, ctx, [], hooks);
  return { ctx, rawRows, questionCount: rawRows.length, batchIndex: 0 };
}

/** Phase 2 — batch 1 only from checkpoint (fast HTTP). */
export async function generateOnboardingDiagnosticPhase2(params, existingRawRows = [], hooks = {}) {
  const ctx = await buildOnboardingWizardContext(params);
  let rawRows = dedupeRawRows(existingRawRows);
  if (rawRows.length === 0) {
    rawRows = await generateOnboardingBatch(0, ctx, rawRows, hooks);
  }
  if (ctx.batchSizes.length > 1) {
    rawRows = await generateOnboardingBatch(1, ctx, rawRows, hooks);
  }
  return {
    ctx,
    rawRows,
    questionCount: rawRows.length,
    batchIndex: Math.min(1, ctx.batchSizes.length - 1),
  };
}

/** Phase 3 — remaining batch(es) + one quality pass. */
export async function generateOnboardingDiagnosticPhase3(params, existingRawRows = [], hooks = {}) {
  const ctx = await buildOnboardingWizardContext(params);
  let rawRows = dedupeRawRows(existingRawRows);

  if (rawRows.length === 0) {
    rawRows = await generateOnboardingBatch(0, ctx, rawRows, hooks);
  }
  for (let i = 2; i < ctx.batchSizes.length; i += 1) {
    rawRows = await generateOnboardingBatch(i, ctx, rawRows, hooks);
  }

  let mapped = mapRawRowsToQuestions(
    (await applyOnboardingQualityGate(rawRows, ctx)).passed,
  );

  const MAX_EXTRA_BATCHES = isRegionalOnboardingLang(ctx) ? 5 : 2;
  for (let extraAttempt = 1;
    mapped.length < ONBOARDING_DIAGNOSTIC_QUESTION_COUNT && extraAttempt <= MAX_EXTRA_BATCHES;
    extraAttempt += 1) {
    const shortfall = ONBOARDING_DIAGNOSTIC_QUESTION_COUNT - mapped.length;
    const batchCount = resolveOnboardingTopUpBatchCount(shortfall, ctx);
    rawRows = await generateOnboardingBatch(
      ctx.batchSizes.length,
      ctx,
      rawRows,
      hooks,
      { count: batchCount, batchLabel: `top-up ${extraAttempt}` },
    );
    mapped = mapRawRowsToQuestions(
      (await applyOnboardingQualityGate(rawRows, ctx)).passed,
    );
  }

  if (mapped.length < ONBOARDING_DIAGNOSTIC_QUESTION_COUNT) {
    const fallback = buildOnboardingFallbackQuestions(params);
    mapped = mergeMappedQuestions(mapped, fallback);
    console.warn('[onboardingDiagnostic] AI shortfall — merged curated fallback MCQs', {
      aiCount: mapped.length,
      target: ONBOARDING_DIAGNOSTIC_QUESTION_COUNT,
    });
  }

  if (mapped.length < ONBOARDING_MIN_SERVE) {
    mapped = buildOnboardingFallbackQuestions(params);
    console.warn('[onboardingDiagnostic] using full curated fallback question set');
  }

  return mapped.slice(0, ONBOARDING_DIAGNOSTIC_QUESTION_COUNT);
}

/** Legacy single-call finish (batch 2+3 path). */
export async function finalizeOnboardingDiagnosticFromCheckpoint(params, existingRawRows = [], hooks = {}) {
  return generateOnboardingDiagnosticPhase3(params, existingRawRows, hooks);
}

/** Fast parallel welcome-test generation across Groq key slots (takes ~3-6s even in regional scripts). */
export async function generateOnboardingDiagnosticQuestions(params, hooks = {}) {
  const ctx = await buildOnboardingWizardContext(params);
  const sizes = ctx.batchSizes || ONBOARDING_BATCH_SIZES;

  const settled = await Promise.allSettled(
    sizes.map((count, idx) =>
      generateOnboardingBatch(
        idx,
        ctx,
        [],
        {},
        {
          count,
          batchLabel: `${idx + 1}/${sizes.length}`,
          groqKeySlot: idx,
          extraHint: idx > 0
            ? ` Focus on distinct sub-topics (wave ${idx + 1}) so questions never overlap.`
            : '',
        },
      ),
    ),
  );

  let rawRows = [];
  for (const res of settled) {
    if (res.status === 'fulfilled' && Array.isArray(res.value)) {
      rawRows = dedupeRawRows([...rawRows, ...res.value]);
    }
  }

  if (typeof hooks?.onBatchComplete === 'function' && rawRows.length > 0) {
    await hooks.onBatchComplete({
      batchIndex: sizes.length - 1,
      totalBatches: sizes.length,
      rows: rawRows.slice(),
      bufferCount: ONBOARDING_DIAGNOSTIC_QUESTION_COUNT + 3,
    });
  }

  return generateOnboardingDiagnosticPhase3(params, rawRows, hooks);
}

function mergeMappedQuestions(existingMapped, incomingMapped) {
  const seen = new Set();
  const merged = [];
  for (const q of [...existingMapped, ...incomingMapped]) {
    const key = String(q?.text || '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .slice(0, 120);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(q);
    if (merged.length >= ONBOARDING_DIAGNOSTIC_QUESTION_COUNT) break;
  }
  return merged;
}

/** Top up with curated fallback MCQs when AI/checkpoint delivery is short of 13. */
export function topUpOnboardingDiagnosticToFullCount(existingQuestions, params = {}) {
  const list = Array.isArray(existingQuestions) ? existingQuestions : [];
  if (list.length >= ONBOARDING_DIAGNOSTIC_QUESTION_COUNT) {
    return list.slice(0, ONBOARDING_DIAGNOSTIC_QUESTION_COUNT);
  }
  const fallback = buildOnboardingFallbackQuestions(params);
  return mergeMappedQuestions(list, fallback).slice(0, ONBOARDING_DIAGNOSTIC_QUESTION_COUNT);
}

function clientKeepRowsToMapped(keepRows) {
  const list = Array.isArray(keepRows) ? keepRows : [];
  const mapped = [];
  for (const row of list) {
    const q = mapRowToQuestion({
      question: row.text || row.question || row.q,
      text: row.text || row.question || row.q,
      options: row.options,
      correctAnswer: row.answer || row.correct,
      explanation: row.solution?.text || row.explanation || '',
      difficulty: row.difficulty,
      topic: row.topic,
    });
    if (q) mapped.push(q);
  }
  return mapped;
}

/** Keep saved MCQs — generate only the shortfall (preview “Add more”). */
export async function topUpOnboardingDiagnosticQuestions(params, keepRows = [], hooks = {}) {
  const ctx = await buildOnboardingWizardContext(params);
  const existingMapped = clientKeepRowsToMapped(keepRows);
  const shortfall = ONBOARDING_DIAGNOSTIC_QUESTION_COUNT - existingMapped.length;

  if (shortfall <= 0) {
    return existingMapped.slice(0, ONBOARDING_DIAGNOSTIC_QUESTION_COUNT);
  }

  const existingRaw = existingMapped.map((q) => ({
    question: q.text,
    text: q.text,
    options: (q.options || []).map((o) => o.text),
    correctAnswer: (q.options || []).findIndex((o) => o.isCorrect),
    explanation: q.solution?.text || '',
    difficulty: q.difficulty,
    topic: q.topic,
  }));

  let rawRows = dedupeRawRows(existingRaw);
  const stemPreview = existingMapped
    .map((q) => String(q.text || '').trim().slice(0, 60))
    .filter(Boolean)
    .join(' | ');

  let merged = existingMapped;
  const MAX_ATTEMPTS = 3;

  for (let attempt = 1;
    attempt <= MAX_ATTEMPTS && merged.length < ONBOARDING_DIAGNOSTIC_QUESTION_COUNT;
    attempt += 1) {
    const need = ONBOARDING_DIAGNOSTIC_QUESTION_COUNT - merged.length;
    const batchCount = resolveOnboardingTopUpBatchCount(need, ctx);
    const keepHint = stemPreview
      ? `\n\nKEEP the user's ${existingMapped.length} saved questions — generate ${batchCount} completely NEW MCQs only. Do NOT repeat or paraphrase these stems: ${stemPreview.slice(0, 1800)}`
      : '';

    rawRows = await generateOnboardingBatch(
      ctx.batchSizes.length,
      ctx,
      rawRows,
      hooks,
      {
        count: batchCount,
        batchLabel: `keep-existing top-up ${attempt}`,
        extraHint: keepHint,
      },
    );

    const { passed } = await applyOnboardingQualityGate(rawRows, ctx);
    const incoming = mapRawRowsToQuestions(passed);
    merged = mergeMappedQuestions(existingMapped, incoming);
  }

  if (merged.length <= existingMapped.length) {
    throw new Error(
      `Could not add more questions. You still have ${existingMapped.length}/${ONBOARDING_DIAGNOSTIC_QUESTION_COUNT}. Please try again.`,
    );
  }

  return merged.slice(0, ONBOARDING_DIAGNOSTIC_QUESTION_COUNT);
}

export async function createOnboardingDiagnosticBank(userId, {
  targetExam,
  outputLanguage,
  questions,
}) {
  const examName = cleanExamDisplayName(targetExam) || 'Diagnostic';
  const bankSubject = inferDiagnosticSubject(examName, '').slice(0, 80) || 'General';
  const lang = String(outputLanguage || 'English').trim() || 'English';
  const title = `${examName} — Welcome Diagnostic (${lang})`;
  const slug =
    `${examName}-onboarding-diagnostic-${lang}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 80) + `-${crypto.randomBytes(3).toString('hex')}`;

  const list = Array.isArray(questions) ? questions : [];
  const totalCount = list.length;

  const newBank = new QuestionBank({
    title,
    slug,
    subject: bankSubject,
    description: `Free onboarding diagnostic for ${examName} in ${lang}.`,
    sections: [],
    questions: list,
    fileUrl: null,
    config: {
      totalQuestions: totalCount,
      marksPerQuestion: 4,
      isOnboardingDiagnostic: true,
      outputLanguage: lang,
      targetExam: examName,
    },
    totalMarks: totalCount * 4,
    tags: ['Onboarding Diagnostic', 'AI Generated', examName, lang],
    isActive: true,
    isPublished: true,
    isGlobal: false,
    paidConfig: { isPaid: false, priceGold: 0, freePreviewCount: 9999 },
    createdBy: userId,
    user: userId,
    createdAt: new Date(),
  });

  await newBank.save();

  await User.findByIdAndUpdate(userId, {
    $set: {
      onboardingDiagnosticBankId: newBank._id,
    },
  });

  return {
    bankId: String(newBank._id),
    title,
    questionCount: totalCount,
    durationMinutes: ONBOARDING_DIAGNOSTIC_DURATION_MINUTES,
    outputLanguage: lang,
    targetExam: examName,
  };
}
