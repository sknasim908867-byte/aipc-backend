/**
 * Read-only audit: latest onboarding diagnostic QuestionBank + AiMcqGenerationLog.
 */
import dotenv from 'dotenv';
dotenv.config({ path: process.env.DOTENV_PATH || '.env.production' });
dotenv.config({ path: '.env' });

import mongoose from 'mongoose';
import QuestionBank from '../models/QuestionBank.js';
import AiMcqGenerationLog from '../models/AiMcqGenerationLog.js';

const FALLBACK_SNIPPETS = [
  'Which article of the Indian Constitution deals with the Right to Equality',
  'The SI unit of electric current is',
  'Who wrote the national anthem of India',
  'If 20% of a number is 50',
  'Which gas is most abundant in the Earth',
];

function solutionText(q) {
  const s = q?.solution;
  if (!s) return '';
  if (typeof s === 'string') return s.trim();
  return String(s.text || '').trim();
}

function isFallbackStem(text) {
  const t = String(text || '').trim();
  return FALLBACK_SNIPPETS.some((snip) => t.includes(snip));
}

const uri = process.env.MONGO_URI?.trim();
if (!uri) {
  console.log(JSON.stringify({ error: 'MONGO_URI not set' }));
  process.exit(1);
}

await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });

const bankMeta = await QuestionBank.findOne({
  $or: [
    { 'config.isOnboardingDiagnostic': true },
    { tags: 'Onboarding Diagnostic' },
    { title: /Welcome Diagnostic|Welcome Test/i },
  ],
})
  .sort({ createdAt: -1 })
  .select('title slug config tags fileUrl createdAt createdBy')
  .lean();

if (!bankMeta) {
  console.log(JSON.stringify({ error: 'No onboarding bank found' }));
  await mongoose.disconnect();
  process.exit(0);
}

const rawBank = await mongoose.connection.db
  .collection('questionbanks')
  .findOne(
    { _id: bankMeta._id },
    { projection: { questions: 1, sections: 1, title: 1, config: 1, tags: 1, fileUrl: 1, createdAt: 1, createdBy: 1 } },
  );

const bank = { ...bankMeta, ...rawBank };

const flat = [
  ...(bank.questions || []),
  ...(bank.sections || []).flatMap((s) => s.questions || []),
];

const log = await AiMcqGenerationLog.findOne({
  onboardingDiagnostic: true,
  userId: bank.createdBy,
})
  .sort({ createdAt: -1 })
  .lean();

const recentLogs = await AiMcqGenerationLog.find({ onboardingDiagnostic: true })
  .sort({ createdAt: -1 })
  .limit(5)
  .lean();

const optionCounts = flat.map((q) => (q.options || []).length);
const fallbackHits = flat.filter((q) => isFallbackStem(q.text)).length;
const solLengths = flat.map((q) => solutionText(q).length);
const emptySolutions = flat.filter((q) => !solutionText(q)).length;

const sampleWithSolution = flat.find((q) => solutionText(q).length > 20) || flat[0];

const correctMapped = flat.map((q) => {
  const opts = q.options || [];
  const correctIdx = opts.findIndex((o) => o.isCorrect === true);
  return {
    optionCount: opts.length,
    hasCorrectFlag: correctIdx >= 0,
    correctIdx,
    correctOptionId: correctIdx >= 0 ? opts[correctIdx]?.id : null,
  };
});

const report = {
  bankId: String(bank._id),
  title: bank.title,
  createdAt: bank.createdAt,
  config: bank.config,
  tags: bank.tags,
  storage: bank.fileUrl ? 'R2' : 'embedded-mongo',
  questionCount: flat.length,
  generationLogForBankUser: log
    ? {
        createdAt: log.createdAt,
        pipeline: log.pipeline,
        requestedQuestions: log.requestedQuestions,
        deliveredQuestions: log.deliveredQuestions,
        partial: log.partial,
        success: log.success,
        errorMessage: log.errorMessage,
        outputLanguage: log.outputLanguage,
        targetExam: log.targetExam,
        generationBatches: log.generationBatches,
      }
    : null,
  recentOnboardingLogs: recentLogs.map((l) => ({
    createdAt: l.createdAt,
    pipeline: l.pipeline,
    deliveredQuestions: l.deliveredQuestions,
    partial: l.partial,
    success: l.success,
    targetExam: l.targetExam,
    outputLanguage: l.outputLanguage,
  })),
  fallbackStemMatches: fallbackHits,
  likelyFallbackBank: fallbackHits >= 3,
  optionCountSummary: {
    allFour: optionCounts.length > 0 && optionCounts.every((n) => n === 4),
    counts: optionCounts,
  },
  solutionSummary: {
    emptyCount: emptySolutions,
    avgChars: solLengths.length
      ? Math.round(solLengths.reduce((a, b) => a + b, 0) / solLengths.length)
      : 0,
    maxChars: Math.max(...solLengths, 0),
  },
  sampleQuestion: sampleWithSolution
    ? {
        text: String(sampleWithSolution.text || '').slice(0, 140),
        optionCount: (sampleWithSolution.options || []).length,
        options: (sampleWithSolution.options || []).map((o) => ({
          id: o.id,
          text: String(o.text || '').slice(0, 50),
          isCorrect: o.isCorrect,
        })),
        solutionPreview: solutionText(sampleWithSolution).slice(0, 700),
        solutionLength: solutionText(sampleWithSolution).length,
        isFallbackStem: isFallbackStem(sampleWithSolution.text),
      }
    : null,
  correctMappingIssues: correctMapped.filter(
    (x) => !x.hasCorrectFlag || x.optionCount !== 4,
  ).length,
};

console.log(JSON.stringify(report, null, 2));
await mongoose.disconnect();
