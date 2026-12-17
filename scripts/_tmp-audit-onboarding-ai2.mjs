import dotenv from 'dotenv';
dotenv.config({ path: '.env.production' });
dotenv.config({ path: '.env' });
import mongoose from 'mongoose';
import AiMcqGenerationLog from '../models/AiMcqGenerationLog.js';

const FALLBACK = [
  'Which article of the Indian Constitution',
  'The SI unit of electric current is',
  'Who wrote the national anthem',
];
const sol = (q) => (typeof q?.solution === 'string' ? q.solution : String(q?.solution?.text || '')).trim();
const isFb = (t) => FALLBACK.some((s) => String(t || '').includes(s));

await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 20000 });
const col = mongoose.connection.db.collection('questionbanks');

const candidates = await col
  .find({
    $or: [
      { 'config.isOnboardingDiagnostic': true },
      { tags: 'Onboarding Diagnostic' },
      { title: /Welcome Diagnostic|Welcome Test|Welcome Test/i },
    ],
  })
  .sort({ createdAt: -1 })
  .limit(15)
  .project({ title: 1, createdAt: 1, config: 1, tags: 1, fileUrl: 1, createdBy: 1, questions: 1 })
  .toArray();

const enriched = candidates.map((b) => {
  const qs = b.questions || [];
  return {
    id: String(b._id),
    title: b.title,
    createdAt: b.createdAt,
    config: b.config,
    fileUrl: Boolean(b.fileUrl),
    qCount: qs.length,
    configTotal: b.config?.totalQuestions,
    fbHits: qs.filter((q) => isFb(q.text)).length,
  };
});

const withQs = enriched.filter((b) => b.qCount > 0);
const best = withQs[0] || enriched[0];
let sample = null;
if (best) {
  const full = candidates.find((b) => String(b._id) === best.id);
  const qs = full?.questions || [];
  const q = qs.find((x) => sol(x).length > 30) || qs[0];
  if (q) {
    const opts = q.options || [];
    const ci = opts.findIndex((o) => o.isCorrect);
    sample = {
      text: String(q.text).slice(0, 160),
      optionCount: opts.length,
      options: opts.map((o) => ({ text: String(o.text).slice(0, 45), isCorrect: o.isCorrect, id: o.id })),
      solutionLen: sol(q).length,
      solutionPreview: sol(q).slice(0, 800),
      isFallback: isFb(q.text),
      correctIdx: ci,
    };
  }
}

const log13 = await AiMcqGenerationLog.findOne({
  onboardingDiagnostic: true,
  deliveredQuestions: 13,
  partial: false,
})
  .sort({ createdAt: -1 })
  .lean();

const logLatest = await AiMcqGenerationLog.findOne({ onboardingDiagnostic: true })
  .sort({ createdAt: -1 })
  .lean();

console.log(
  JSON.stringify(
    {
      candidateBanks: enriched,
      banksWithEmbeddedQuestions: withQs.length,
      inspectedBank: best,
      sampleQuestion: sample,
      latestFull13Log: log13,
      latestLogAny: logLatest,
    },
    null,
    2,
  ),
);
await mongoose.disconnect();
